import { beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../../src/domain/clock";
import {
  ForbiddenError,
  IdempotencyKeyReusedError,
  IdempotencyKeyTombstonedError,
  UnauthenticatedError,
  ValidationError,
} from "../../src/domain/errors";
import { sequenceIdGenerator } from "../../src/domain/id";
import {
  TRANSACTIONS_ADMIN_SCOPE,
  type AuthContext,
  type RequestContext,
} from "../../src/domain/requestContext";
import {
  parseCreateTransactionCommand,
  type CreateTransactionCommand,
} from "../../src/domain/transaction";
import { TransactionService } from "../../src/services/transactionService";
import {
  ACTOR_A,
  ACTOR_ADMIN,
  FakeTransactionRepository,
  ID_POOL,
  RecordingLogger,
  TRANSACTION_ID_1,
  TRANSACTION_ID_2,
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

function commandFor(overrides: Partial<CreateTransactionCommand> = {}): CreateTransactionCommand {
  return {
    ...parseCreateTransactionCommand({
      userId: USER_A,
      amountMinor: 12_345,
      currency: "GBP",
      direction: "debit",
      description: "Invoice 4417",
    }),
    ...overrides,
  };
}

describe("TransactionService", () => {
  let repository: FakeTransactionRepository;
  let logger: RecordingLogger;
  let service: TransactionService;

  function build(batchSize?: number): void {
    repository = new FakeTransactionRepository(batchSize);
    logger = new RecordingLogger();
    service = new TransactionService({
      repository,
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger,
    });
  }

  beforeEach(() => {
    build();
  });

  describe("create", () => {
    it("posts an entry with a server-generated id and UTC timestamp", async () => {
      const result = await service.create(contextFor(selfActor), commandFor(), KEY);

      expect(result.replayed).toBe(false);
      expect(result.transaction).toEqual({
        id: TRANSACTION_ID_1,
        userId: USER_A,
        amountMinor: 12_345,
        currency: "GBP",
        direction: "debit",
        description: "Invoice 4417",
        idempotencyKey: KEY,
        createdAt: "2026-08-28T10:00:00.000Z",
        deletedAt: null,
        deletedBy: null,
      });
    });

    it("logs the post as an auditable business event carrying the correlation id", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);

      const line = logger.find("transaction posted");
      expect(line?.level).toBe("info");
      expect(line?.fields).toMatchObject({
        correlationId: CORRELATION_ID,
        transactionId: TRANSACTION_ID_1,
        userId: USER_A,
        amountMinor: 12_345,
        currency: "GBP",
        direction: "debit",
      });
    });

    it("does not log the free-text description", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);
      expect(JSON.stringify(logger.lines)).not.toContain("Invoice 4417");
    });

    it("lets an admin post on another user's behalf", async () => {
      const result = await service.create(contextFor(adminActor), commandFor(), KEY);
      expect(result.transaction.userId).toBe(USER_A);
    });

    it("refuses a caller posting to a user they are not entitled to", async () => {
      await expect(
        service.create(contextFor(selfActor), commandFor({ userId: USER_B }), KEY),
      ).rejects.toThrowError(ForbiddenError);
      expect(repository.allRows()).toHaveLength(0);
    });

    it.each(["not-a-uuid", "", "0190a1b2-c3d4-7e00-8f00"])(
      "rejects the malformed target userId %o as a validation failure, not a 500",
      async (userId) => {
        // Admin scope, so authorization passes and the id would otherwise reach a
        // UUID column and surface as a driver error.
        await expect(
          service.create(contextFor(adminActor), commandFor({ userId }), KEY),
        ).rejects.toThrowError(ValidationError);
        expect(repository.allRows()).toHaveLength(0);
      },
    );

    it("rejects a malformed actor before anything else", async () => {
      await expect(
        service.create(
          contextFor({ ...selfActor, actorId: "svc-reconciler" }),
          commandFor(),
          KEY,
        ),
      ).rejects.toThrowError(UnauthenticatedError);
      expect(repository.allRows()).toHaveLength(0);
    });

    it("checks the actor before the target, so a doubly-bad request fails closed", async () => {
      await expect(
        service.create(
          contextFor({ ...selfActor, actorId: "bad" }),
          commandFor({ userId: "also-bad" }),
          KEY,
        ),
      ).rejects.toThrowError(UnauthenticatedError);
    });

    it("authorizes before validating the idempotency key", async () => {
      await expect(
        service.create(contextFor(selfActor), commandFor({ userId: USER_B }), "bad key"),
      ).rejects.toThrowError(ForbiddenError);
    });

    it.each([undefined, null, "", "short", "has spaces"])(
      "refuses the malformed idempotency key %o",
      async (key) => {
        await expect(service.create(contextFor(selfActor), commandFor(), key)).rejects.toThrowError(
          ValidationError,
        );
        expect(repository.allRows()).toHaveLength(0);
      },
    );

    it("replays the original entry when the same key and payload are retried", async () => {
      const first = await service.create(contextFor(selfActor), commandFor(), KEY);
      const second = await service.create(contextFor(selfActor), commandFor(), KEY);

      expect(second.replayed).toBe(true);
      expect(second.transaction).toEqual(first.transaction);
      expect(repository.allRows()).toHaveLength(1);
    });

    it("refuses a key reused for a different payload", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);

      await expect(
        service.create(contextFor(selfActor), commandFor({ amountMinor: 999 }), KEY),
      ).rejects.toThrowError(IdempotencyKeyReusedError);
      expect(repository.allRows()).toHaveLength(1);
    });

    it("refuses a key whose entry has been tombstoned", async () => {
      // Replaying would report a live transaction that reads will never return;
      // re-inserting would resurrect data an erasure deliberately removed.
      await service.create(contextFor(selfActor), commandFor(), KEY);
      await service.deleteAllForUser(contextFor(selfActor), USER_A);

      await expect(
        service.create(contextFor(selfActor), commandFor(), KEY),
      ).rejects.toThrowError(IdempotencyKeyTombstonedError);
      expect(repository.allRows()).toHaveLength(1);
    });

    it("prefers the tombstone error over the payload-mismatch error", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);
      await service.deleteAllForUser(contextFor(selfActor), USER_A);

      await expect(
        service.create(contextFor(selfActor), commandFor({ amountMinor: 999 }), KEY),
      ).rejects.toThrowError(IdempotencyKeyTombstonedError);
    });

    it("warns when a key resolves to a tombstoned entry", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);
      await service.deleteAllForUser(contextFor(selfActor), USER_A);
      await service.create(contextFor(selfActor), commandFor(), KEY).catch(() => undefined);

      const line = logger.find("idempotency key resolves to a tombstoned entry");
      expect(line?.level).toBe("warn");
      expect(line?.fields).toMatchObject({ correlationId: CORRELATION_ID });
    });

    it("warns when a key is reused for a different payload", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);
      await service
        .create(contextFor(selfActor), commandFor({ currency: "EUR" }), KEY)
        .catch(() => undefined);

      const line = logger.find("idempotency key reused with a different payload");
      expect(line?.level).toBe("warn");
    });

    it("logs a replay distinctly from a fresh post", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);
      await service.create(contextFor(selfActor), commandFor(), KEY);

      expect(logger.messages()).toContain("transaction posted");
      expect(logger.messages()).toContain("transaction create replayed");
    });

    it("treats the same key under different users as independent", async () => {
      await service.create(contextFor(selfActor), commandFor(), KEY);
      const other = await service.create(
        contextFor(adminActor),
        commandFor({ userId: USER_B }),
        KEY,
      );

      expect(other.replayed).toBe(false);
      expect(repository.allRows()).toHaveLength(2);
    });

    it("does not lose an entry created while a delete-all is in flight", async () => {
      // Models the interleaving the advisory lock exists to order: a create that
      // commits during a sweep must be visible afterwards rather than silently
      // tombstoned by a stale snapshot, and must not be reported as deleted.
      await service.create(contextFor(selfActor), commandFor(), "key-00000001");

      let interleaved = false;
      repository.onBeforeInsert = async () => {
        if (interleaved) {
          return;
        }
        interleaved = true;
        await service.deleteAllForUser(contextFor(selfActor), USER_A);
      };

      const posted = await service.create(
        contextFor(selfActor),
        commandFor({ amountMinor: 500 }),
        "key-00000002",
      );

      expect(posted.transaction.deletedAt).toBeNull();
      const active = await service.getByUser(contextFor(selfActor), USER_A);
      expect(active.map((entry) => entry.id)).toEqual([posted.transaction.id]);
    });
  });

  describe("getByUser", () => {
    beforeEach(async () => {
      await service.create(contextFor(selfActor), commandFor(), "key-00000001");
      await service.create(
        contextFor(selfActor),
        commandFor({ amountMinor: 500, direction: "credit" }),
        "key-00000002",
      );
      await service.create(contextFor(adminActor), commandFor({ userId: USER_B }), "key-00000003");
    });

    it("returns only the requested user's entries", async () => {
      const transactions = await service.getByUser(contextFor(selfActor), USER_A);

      expect(transactions).toHaveLength(2);
      expect(transactions.every((entry) => entry.userId === USER_A)).toBe(true);
    });

    it("orders newest first, breaking ties on id descending", async () => {
      const transactions = await service.getByUser(contextFor(selfActor), USER_A);
      expect(transactions.map((entry) => entry.id)).toEqual([TRANSACTION_ID_2, TRANSACTION_ID_1]);
    });

    it("accepts the string bounds a query string produces", async () => {
      const transactions = await service.getByUser(contextFor(selfActor), USER_A, {
        limit: "1",
        offset: "1",
      });
      expect(transactions.map((entry) => entry.id)).toEqual([TRANSACTION_ID_1]);
    });

    it("rejects out-of-range bounds rather than passing them to the store", async () => {
      await expect(
        service.getByUser(contextFor(selfActor), USER_A, { limit: 100_000 }),
      ).rejects.toThrowError(ValidationError);
    });

    it("rejects an unparsable limit", async () => {
      await expect(
        service.getByUser(contextFor(selfActor), USER_A, { limit: "abc" }),
      ).rejects.toThrowError(ValidationError);
    });

    it("excludes tombstoned entries", async () => {
      await service.deleteAllForUser(contextFor(selfActor), USER_A);
      expect(await service.getByUser(contextFor(selfActor), USER_A)).toEqual([]);
    });

    it("refuses a caller reading another user's entries", async () => {
      await expect(service.getByUser(contextFor(selfActor), USER_B)).rejects.toThrowError(
        ForbiddenError,
      );
    });

    it("rejects a malformed target userId", async () => {
      await expect(
        service.getByUser(contextFor(adminActor), "not-a-uuid"),
      ).rejects.toThrowError(ValidationError);
    });

    it("rejects a malformed actor", async () => {
      await expect(
        service.getByUser(contextFor({ ...selfActor, actorId: "nope" }), USER_A),
      ).rejects.toThrowError(UnauthenticatedError);
    });

    it("lets an admin read any user's entries", async () => {
      expect(await service.getByUser(contextFor(adminActor), USER_A)).toHaveLength(2);
    });
  });

  describe("deleteAllForUser", () => {
    beforeEach(async () => {
      await service.create(contextFor(selfActor), commandFor(), "key-00000001");
      await service.create(contextFor(selfActor), commandFor({ amountMinor: 7 }), "key-00000002");
      await service.create(contextFor(adminActor), commandFor({ userId: USER_B }), "key-00000003");
    });

    it("reports how many entries were tombstoned and that the sweep completed", async () => {
      expect(await service.deleteAllForUser(contextFor(selfActor), USER_A)).toEqual({
        deletedCount: 2,
        drained: true,
      });
    });

    it("preserves the rows and stamps who deleted them and when", async () => {
      await service.deleteAllForUser(contextFor(selfActor), USER_A);

      const rows = repository.allRows().filter((row) => row.userId === USER_A);
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.deletedAt).toBe("2026-08-28T10:00:00.000Z");
        expect(row.deletedBy).toBe(ACTOR_A);
        expect(row.amountMinor).toBeTypeOf("number");
      }
    });

    it("leaves other users' entries untouched", async () => {
      await service.deleteAllForUser(contextFor(selfActor), USER_A);

      const otherRows = repository.allRows().filter((row) => row.userId === USER_B);
      expect(otherRows).toHaveLength(1);
      expect(otherRows[0]?.deletedAt).toBeNull();
    });

    it("is idempotent: a second call tombstones nothing further", async () => {
      expect((await service.deleteAllForUser(contextFor(selfActor), USER_A)).deletedCount).toBe(2);
      expect((await service.deleteAllForUser(contextFor(selfActor), USER_A)).deletedCount).toBe(0);
    });

    it("returns zero for a user with no entries", async () => {
      build();
      expect(await service.deleteAllForUser(contextFor(selfActor), USER_A)).toEqual({
        deletedCount: 0,
        drained: true,
      });
    });

    it("writes an audit line naming the actor and the count", async () => {
      await service.deleteAllForUser(contextFor(selfActor), USER_A);

      const line = logger.find("transactions tombstoned for user");
      expect(line?.level).toBe("info");
      expect(line?.fields).toMatchObject({
        correlationId: CORRELATION_ID,
        userId: USER_A,
        deletedCount: 2,
        deletedBy: ACTOR_A,
      });
    });

    it("warns instead of claiming success when the sweep did not drain", async () => {
      build(1);
      await service.create(contextFor(selfActor), commandFor(), "key-00000001");
      await service.create(contextFor(selfActor), commandFor({ amountMinor: 7 }), "key-00000002");

      const result = await service.deleteAllForUser(contextFor(selfActor), USER_A);

      expect(result).toEqual({ deletedCount: 1, drained: false });
      const line = logger.find("transaction erasure incomplete; call again to continue");
      expect(line?.level).toBe("warn");
    });

    it("refuses a caller deleting another user's entries", async () => {
      await expect(service.deleteAllForUser(contextFor(selfActor), USER_B)).rejects.toThrowError(
        ForbiddenError,
      );
      expect(repository.allRows().every((row) => row.deletedAt === null)).toBe(true);
    });

    it("rejects a malformed target userId", async () => {
      await expect(
        service.deleteAllForUser(contextFor(adminActor), "not-a-uuid"),
      ).rejects.toThrowError(ValidationError);
      expect(repository.allRows().every((row) => row.deletedAt === null)).toBe(true);
    });

    it("rejects a malformed actor", async () => {
      await expect(
        service.deleteAllForUser(contextFor({ ...selfActor, actorId: "nope" }), USER_A),
      ).rejects.toThrowError(UnauthenticatedError);
    });

    it("lets an admin delete any user's entries", async () => {
      expect((await service.deleteAllForUser(contextFor(adminActor), USER_A)).deletedCount).toBe(2);
    });

    it("still allows a later post with a fresh key, since the ledger is not closed", async () => {
      await service.deleteAllForUser(contextFor(selfActor), USER_A);

      const posted = await service.create(contextFor(selfActor), commandFor(), "key-00000009");
      expect(posted.replayed).toBe(false);
      expect(await service.getByUser(contextFor(selfActor), USER_A)).toHaveLength(1);
    });
  });
});
