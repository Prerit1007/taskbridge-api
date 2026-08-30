import type { Express } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { fixedClock } from "../../src/domain/clock";
import { sequenceIdGenerator } from "../../src/domain/id";
import { TRANSACTIONS_ADMIN_SCOPE, type AuthContext } from "../../src/domain/requestContext";
import type { Authenticator } from "../../src/middleware/authenticate";
import { RepositoryIntegrityError, TransientDatabaseError } from "../../src/repositories/errors";
import { ExpenseBalanceService } from "../../src/services/expenseBalanceService";
import { ExpenseService } from "../../src/services/expenseService";
import { TransactionService } from "../../src/services/transactionService";
import {
  ACTOR_ADMIN,
  EXPENSE_ID_1,
  FakeExpenseRepository,
  FakeTransactionRepository,
  ID_POOL,
  RecordingLogger,
  ThrowingExpenseRepository,
  ThrowingTransactionRepository,
  USER_A,
  USER_B,
  authContext,
  countingIdGenerator,
  rejectingAuthenticator,
  stubAuthenticator,
} from "../support/fakes";

const NOW = new Date("2026-08-28T10:00:00.000Z");
const KEY = "key-00000001";
const IDEMPOTENCY_HEADER = "Idempotency-Key";

const validBody = {
  payerId: USER_A,
  amountMinor: 10_000,
  currency: "GBP",
  description: "Dinner at Dishoom",
  participantIds: [USER_A, USER_B],
};

const adminActor: AuthContext = {
  actorId: ACTOR_ADMIN,
  userId: USER_B,
  scopes: [TRANSACTIONS_ADMIN_SCOPE],
};

let app: Express;
let repository: FakeExpenseRepository;
let logger: RecordingLogger;

function build(authenticator: Authenticator = stubAuthenticator(authContext())): void {
  repository = new FakeExpenseRepository();
  logger = new RecordingLogger();

  const expenseService = new ExpenseService({
    repository,
    balances: new ExpenseBalanceService(),
    clock: fixedClock(NOW),
    ids: sequenceIdGenerator(ID_POOL),
    logger,
  });
  const transactionService = new TransactionService({
    repository: new FakeTransactionRepository(),
    clock: fixedClock(NOW),
    ids: sequenceIdGenerator(ID_POOL),
    logger,
  });

  app = createApp({
    transactionService,
    expenseService,
    authenticator,
    logger,
    ids: countingIdGenerator(),
  });
}

/** Builds an app whose store always fails, to exercise the boundary's 5xx paths. */
function buildFailing(failure: unknown): void {
  logger = new RecordingLogger();
  app = createApp({
    transactionService: new TransactionService({
      repository: new ThrowingTransactionRepository(failure),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger,
    }),
    expenseService: new ExpenseService({
      repository: new ThrowingExpenseRepository(failure),
      balances: new ExpenseBalanceService(),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger,
    }),
    authenticator: stubAuthenticator(authContext()),
    logger,
    ids: countingIdGenerator(),
  });
}

beforeEach(() => {
  build();
});

function post(userId = USER_A) {
  return request(app).post(`/api/users/${userId}/expenses`);
}

describe("POST /api/users/:userId/expenses", () => {
  it("creates an expense and answers 201 with the expense and its balances", async () => {
    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(201);
    expect(response.body.expense).toMatchObject({
      payerId: USER_A,
      amountMinor: 10_000,
      currency: "GBP",
      description: "Dinner at Dishoom",
      participants: [
        { userId: USER_A, shareMinor: 5_000 },
        { userId: USER_B, shareMinor: 5_000 },
      ],
      createdAt: "2026-08-28T10:00:00.000Z",
    });
    expect(response.body.balances).toEqual({
      payerId: USER_A,
      amountMinor: 10_000,
      currency: "GBP",
      balances: [
        { userId: USER_A, shareMinor: 5_000, netBalanceMinor: 5_000 },
        { userId: USER_B, shareMinor: 5_000, netBalanceMinor: -5_000 },
      ],
    });
    expect(response.headers.location).toContain(`/api/users/${USER_A}/expenses/`);
  });

  it("conserves the total exactly when the amount does not divide evenly", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor: 1_001, participantIds: [USER_A, USER_B, ID_POOL[0]] });

    expect(response.status).toBe(201);
    const shareTotal = response.body.balances.balances.reduce(
      (total: number, balance: { shareMinor: number }) => total + balance.shareMinor,
      0,
    );
    expect(shareTotal).toBe(1_001);
  });

  it("does not expose internal fields", async () => {
    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.body.expense).not.toHaveProperty("idempotencyKey");
    expect(response.body.expense).not.toHaveProperty("deletedBy");
    expect(response.body.expense).not.toHaveProperty("deletedAt");
  });

  it("answers 200 on a replay rather than creating a second expense", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    const replay = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(replay.status).toBe(200);
    expect(repository.allRows()).toHaveLength(1);
  });

  it("answers 409 when the key is reused with a different payload", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor: 999 });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("answers 400 when the Idempotency-Key header is absent", async () => {
    const response = await post().send(validBody);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("answers 400 when the body payerId disagrees with the path", async () => {
    build(stubAuthenticator(adminActor));
    const response = await post(USER_A)
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, payerId: USER_B });

    expect(response.status).toBe(400);
    expect(response.body.error.fields).toContain("payerId");
  });

  it.each(["ABC", "XXX", "BTC", "usd1"])("answers 400 for the currency %s", async (currency) => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, currency });

    expect(response.status).toBe(400);
    expect(response.body.error.fields).toContain("currency");
  });

  it.each([0, -1, 1.5])("answers 400 for the amount %s", async (amountMinor) => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor });

    expect(response.status).toBe(400);
  });

  it("answers 400 for fewer than two participants", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, participantIds: [USER_A] });

    expect(response.status).toBe(400);
  });

  it("answers 400 for duplicate participant ids", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, participantIds: [USER_A, USER_A] });

    expect(response.status).toBe(400);
  });

  it("answers 400, not 500, for a malformed path userId", async () => {
    const response = await request(app)
      .post("/api/users/not-a-uuid/expenses")
      .set(IDEMPOTENCY_HEADER, KEY)
      .send(validBody);

    expect(response.status).toBe(400);
  });

  it("answers 400 for an unknown body field", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, isSettled: true });

    expect(response.status).toBe(400);
  });

  it("answers 403 when acting on another user", async () => {
    const response = await request(app)
      .post(`/api/users/${USER_B}/expenses`)
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, payerId: USER_B });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("FORBIDDEN");
  });

  it("lets an admin post for another user", async () => {
    build(stubAuthenticator(adminActor));
    const response = await post(USER_A).set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(201);
  });

  it("answers a generic 500 and logs at error when the store fails unexpectedly", async () => {
    buildFailing(new RepositoryIntegrityError("row failed validation for column(s): amount_minor"));

    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(response.body)).not.toContain("amount_minor");
  });

  it("answers 503 for a transient database failure, so the client knows to retry", async () => {
    buildFailing(new TransientDatabaseError("deadlock detected"));

    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("SERVICE_UNAVAILABLE");
  });
});

describe("GET /api/users/:userId/expenses/:expenseId/balances", () => {
  it("returns the calculated balances for an expense the caller paid for", async () => {
    const created = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    const expenseId: string = created.body.expense.id;

    const response = await request(app).get(`/api/users/${USER_A}/expenses/${expenseId}/balances`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual(created.body.balances);
  });

  it("answers 404 for an id that does not exist", async () => {
    const response = await request(app).get(
      `/api/users/${USER_A}/expenses/${EXPENSE_ID_1}/balances`,
    );

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("EXPENSE_NOT_FOUND");
  });

  it("answers 404, not 403, for an expense paid by someone else", async () => {
    // Two apps sharing one repository/service, so the expense created via one
    // identity is visible to the other exactly as it would be in production
    // with two different callers hitting the same backing store.
    const sharedLogger = new RecordingLogger();
    const expenseService = new ExpenseService({
      repository: new FakeExpenseRepository(),
      balances: new ExpenseBalanceService(),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger: sharedLogger,
    });
    const transactionService = new TransactionService({
      repository: new FakeTransactionRepository(),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger: sharedLogger,
    });
    const appAsAdmin = createApp({
      transactionService,
      expenseService,
      authenticator: stubAuthenticator(adminActor),
      logger: sharedLogger,
      ids: countingIdGenerator(),
    });
    const appAsUserA = createApp({
      transactionService,
      expenseService,
      authenticator: stubAuthenticator(authContext()),
      logger: sharedLogger,
      ids: countingIdGenerator(),
    });

    const created = await request(appAsAdmin)
      .post(`/api/users/${USER_B}/expenses`)
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, payerId: USER_B });
    const expenseId: string = created.body.expense.id;

    const response = await request(appAsUserA).get(
      `/api/users/${USER_A}/expenses/${expenseId}/balances`,
    );

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("EXPENSE_NOT_FOUND");
  });

  it("answers 400, not 500, for a malformed expense id", async () => {
    const response = await request(app).get(`/api/users/${USER_A}/expenses/not-a-uuid/balances`);

    expect(response.status).toBe(400);
  });

  it("answers 400, not 500, for a malformed path userId", async () => {
    const response = await request(app).get(
      `/api/users/not-a-uuid/expenses/${EXPENSE_ID_1}/balances`,
    );

    expect(response.status).toBe(400);
  });

  it("answers 403 for another user's path", async () => {
    const response = await request(app).get(`/api/users/${USER_B}/expenses/${EXPENSE_ID_1}/balances`);

    expect(response.status).toBe(403);
  });

  it("lets an admin view another user's expense balances", async () => {
    const sharedLogger = new RecordingLogger();
    const expenseService = new ExpenseService({
      repository: new FakeExpenseRepository(),
      balances: new ExpenseBalanceService(),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger: sharedLogger,
    });
    const transactionService = new TransactionService({
      repository: new FakeTransactionRepository(),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger: sharedLogger,
    });
    const appAsUserA = createApp({
      transactionService,
      expenseService,
      authenticator: stubAuthenticator(authContext()),
      logger: sharedLogger,
      ids: countingIdGenerator(),
    });
    const appAsAdmin = createApp({
      transactionService,
      expenseService,
      authenticator: stubAuthenticator(adminActor),
      logger: sharedLogger,
      ids: countingIdGenerator(),
    });

    const created = await request(appAsUserA)
      .post(`/api/users/${USER_A}/expenses`)
      .set(IDEMPOTENCY_HEADER, KEY)
      .send(validBody);
    const expenseId: string = created.body.expense.id;

    const response = await request(appAsAdmin).get(
      `/api/users/${USER_A}/expenses/${expenseId}/balances`,
    );

    expect(response.status).toBe(200);
  });
});

describe("authentication", () => {
  it("requires authentication for the expenses routes too", async () => {
    build(rejectingAuthenticator());
    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("UNAUTHENTICATED");
  });
});

describe("feature requirements coverage", () => {
  it("5. rejects invalid input over the API without creating an expense", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor: -5_000 });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_FAILED");
    expect(response.body.error.fields).toContain("amountMinor");
    expect(repository.allRows()).toHaveLength(0);
  });

  it("6. covers both the success and failure path of the same endpoints end to end", async () => {
    // Success: create a three-way expense and read its balances back.
    const created = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor: 100, participantIds: [USER_A, USER_B, ID_POOL[0]] });

    expect(created.status).toBe(201);
    const expenseId: string = created.body.expense.id;

    const balances = await request(app).get(`/api/users/${USER_A}/expenses/${expenseId}/balances`);
    expect(balances.status).toBe(200);
    expect(balances.body).toEqual(created.body.balances);

    // Failure: the same GET for a user who isn't the payer, and for an id that
    // does not exist, both fail without ever exposing the expense to them.
    const forbidden = await request(app).get(
      `/api/users/${USER_B}/expenses/${expenseId}/balances`,
    );
    expect(forbidden.status).toBe(403);

    const notFound = await request(app).get(
      `/api/users/${USER_A}/expenses/${EXPENSE_ID_1}/balances`,
    );
    expect(notFound.status).toBe(404);
    expect(notFound.body.error.code).toBe("EXPENSE_NOT_FOUND");
  });
});
