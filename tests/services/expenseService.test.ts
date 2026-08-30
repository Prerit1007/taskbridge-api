import { beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../../src/domain/clock";
import {
  ExpenseNotFoundError,
  ForbiddenError,
  IdempotencyKeyReusedError,
  IdempotencyKeyTombstonedError,
  UnauthenticatedError,
  ValidationError,
} from "../../src/domain/errors";
import { parseCreateExpenseCommand, type CreateExpenseCommand } from "../../src/domain/expense";
import { sequenceIdGenerator } from "../../src/domain/id";
import {
  TRANSACTIONS_ADMIN_SCOPE,
  type AuthContext,
  type RequestContext,
} from "../../src/domain/requestContext";
import { ExpenseBalanceService } from "../../src/services/expenseBalanceService";
import { ExpenseService } from "../../src/services/expenseService";
import {
  ACTOR_A,
  ACTOR_ADMIN,
  EXPENSE_ID_1,
  FakeExpenseRepository,
  ID_POOL,
  RecordingLogger,
  USER_A,
  USER_B,
} from "../support/fakes";

const NOW = new Date("2026-08-28T10:00:00.000Z");
const CORRELATION_ID = "corr-0190a1b2";
const KEY = "key-00000001";

const selfActor: AuthContext = { actorId: ACTOR_A, userId: USER_A, scopes: [] };
const adminActor: AuthContext = {
  actorId: ACTOR_ADMIN,
  userId: USER_B,
  scopes: [TRANSACTIONS_ADMIN_SCOPE],
};

function contextFor(actor: AuthContext): RequestContext {
  return { correlationId: CORRELATION_ID, actor };
}

function commandFor(overrides: Partial<CreateExpenseCommand> = {}): CreateExpenseCommand {
  return {
    ...parseCreateExpenseCommand({
      payerId: USER_A,
      amountMinor: 10_000,
      currency: "GBP",
      description: "Dinner at Dishoom",
      participantIds: [USER_A, USER_B],
    }),
    ...overrides,
  };
}

let repository: FakeExpenseRepository;
let logger: RecordingLogger;
let service: ExpenseService;

beforeEach(() => {
  repository = new FakeExpenseRepository();
  logger = new RecordingLogger();
  service = new ExpenseService({
    repository,
    balances: new ExpenseBalanceService(),
    clock: fixedClock(NOW),
    ids: sequenceIdGenerator(ID_POOL),
    logger,
  });
});

describe("create", () => {
  it("posts a new expense and reports it as not replayed", async () => {
    const result = await service.create(contextFor(selfActor), commandFor(), KEY);

    expect(result.replayed).toBe(false);
    expect(result.expense.payerId).toBe(USER_A);
    expect(result.expense.participants).toEqual([
      { userId: USER_A, shareMinor: 5_000 },
      { userId: USER_B, shareMinor: 5_000 },
    ]);
  });

  it("stamps a server-generated id and creation time", async () => {
    const result = await service.create(contextFor(selfActor), commandFor(), KEY);

    expect(result.expense.id).toBe(ID_POOL[0]);
    expect(result.expense.createdAt).toBe(NOW.toISOString());
  });

  it("returns balances computed via the balance calculation service", async () => {
    const result = await service.create(contextFor(selfActor), commandFor(), KEY);

    expect(result.balances).toEqual({
      payerId: USER_A,
      amountMinor: 10_000,
      currency: "GBP",
      balances: [
        { userId: USER_A, shareMinor: 5_000, netBalanceMinor: 5_000 },
        { userId: USER_B, shareMinor: 5_000, netBalanceMinor: -5_000 },
      ],
    });
  });

  it("rejects a malformed idempotency key before touching the repository", async () => {
    await expect(
      service.create(contextFor(selfActor), commandFor(), "short"),
    ).rejects.toThrowError(ValidationError);
    expect(repository.allRows()).toHaveLength(0);
  });

  it("replays an identical retry rather than creating a second expense", async () => {
    await service.create(contextFor(selfActor), commandFor(), KEY);
    const replay = await service.create(contextFor(selfActor), commandFor(), KEY);

    expect(replay.replayed).toBe(true);
    expect(repository.allRows()).toHaveLength(1);
  });

  it("rejects a reused key with a different payload", async () => {
    await service.create(contextFor(selfActor), commandFor(), KEY);

    await expect(
      service.create(contextFor(selfActor), commandFor({ amountMinor: 20_000 }), KEY),
    ).rejects.toThrowError(IdempotencyKeyReusedError);
  });

  it("rejects a key that resolves to a tombstoned expense", async () => {
    const created = await service.create(contextFor(selfActor), commandFor(), KEY);
    repository.tombstone(created.expense.id, "2026-08-28T11:00:00.000Z", ACTOR_A);

    await expect(service.create(contextFor(selfActor), commandFor(), KEY)).rejects.toThrowError(
      IdempotencyKeyTombstonedError,
    );
  });

  it("rejects a malformed actor identity", async () => {
    const malformed: AuthContext = { actorId: "nope", userId: USER_A, scopes: [] };
    await expect(
      service.create(contextFor(malformed), commandFor(), KEY),
    ).rejects.toThrowError(UnauthenticatedError);
  });

  it("rejects acting on another user's payerId", async () => {
    await expect(
      service.create(contextFor(selfActor), commandFor({ payerId: USER_B }), KEY),
    ).rejects.toThrowError(ForbiddenError);
  });

  it("lets an admin create an expense for another payer", async () => {
    const result = await service.create(contextFor(adminActor), commandFor(), KEY);
    expect(result.replayed).toBe(false);
  });

  it("logs the creation as an auditable business event without leaking the description", async () => {
    await service.create(contextFor(selfActor), commandFor(), KEY);

    const line = logger.find("expense posted");
    expect(line?.level).toBe("info");
    expect(JSON.stringify(line?.fields)).not.toContain("Dishoom");
  });
});

describe("getBalances", () => {
  it("returns balances for an expense the caller paid for", async () => {
    const created = await service.create(contextFor(selfActor), commandFor(), KEY);

    const balances = await service.getBalances(
      contextFor(selfActor),
      USER_A,
      created.expense.id,
    );

    expect(balances).toEqual(created.balances);
  });

  it("rejects a malformed expense id", async () => {
    await expect(
      service.getBalances(contextFor(selfActor), USER_A, "not-a-uuid"),
    ).rejects.toThrowError(ValidationError);
  });

  it("answers not-found for an id that does not exist", async () => {
    await expect(
      service.getBalances(contextFor(selfActor), USER_A, EXPENSE_ID_1),
    ).rejects.toThrowError(ExpenseNotFoundError);
  });

  it("answers not-found, not forbidden, for an expense paid by someone else", async () => {
    const created = await service.create(contextFor(adminActor), commandFor({ payerId: USER_B }), KEY);

    await expect(
      service.getBalances(contextFor(selfActor), USER_A, created.expense.id),
    ).rejects.toThrowError(ExpenseNotFoundError);
  });

  it("answers not-found for a tombstoned expense", async () => {
    const created = await service.create(contextFor(selfActor), commandFor(), KEY);
    repository.tombstone(created.expense.id, "2026-08-28T11:00:00.000Z", ACTOR_A);

    await expect(
      service.getBalances(contextFor(selfActor), USER_A, created.expense.id),
    ).rejects.toThrowError(ExpenseNotFoundError);
  });

  it("lets an admin view another user's expense balances", async () => {
    const created = await service.create(contextFor(selfActor), commandFor(), KEY);

    const balances = await service.getBalances(contextFor(adminActor), USER_A, created.expense.id);
    expect(balances).toEqual(created.balances);
  });
});
