import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { fixedClock, systemClock } from "../../src/domain/clock";
import {
  ConcurrentRequestError,
  IdempotencyKeyTombstonedError,
} from "../../src/domain/errors";
import { createUuidV7Generator } from "../../src/domain/id";
import type { RequestContext } from "../../src/domain/requestContext";
import { parseCreateTransactionCommand } from "../../src/domain/transaction";
import { createPool, createTransactionalDatabase } from "../../src/repositories/pool";
import { PostgresTransactionRepository } from "../../src/repositories/transactionRepository";
import { TransactionService } from "../../src/services/transactionService";
import { ACTOR_A, RecordingLogger, USER_A } from "../support/fakes";

/**
 * The only place the concurrency fixes can actually be proven. Everything else in
 * the suite stubs the driver, which cannot reproduce PostgreSQL's snapshot
 * semantics — the very thing that made `insertIfAbsent` return a 500 under
 * concurrent duplicates.
 *
 * Runs only when DATABASE_URL points at a database with both migrations applied:
 *
 *   $env:DATABASE_URL="postgres://..."; npm run migrate; npm test
 */
const DATABASE_URL = process.env.DATABASE_URL;

describe.skipIf(!DATABASE_URL)("transactions against PostgreSQL", () => {
  let pool: Pool;
  let service: TransactionService;
  let repository: PostgresTransactionRepository;
  let logger: RecordingLogger;

  const context: RequestContext = {
    correlationId: "integration-1",
    actor: { actorId: ACTOR_A, userId: USER_A, scopes: [] },
  };

  function command(overrides: Record<string, unknown> = {}) {
    return parseCreateTransactionCommand({
      userId: USER_A,
      amountMinor: 12_345,
      currency: "GBP",
      direction: "debit",
      description: "Invoice 4417",
      ...overrides,
    });
  }

  beforeAll(() => {
    if (DATABASE_URL === undefined) {
      throw new Error("unreachable: guarded by describe.skipIf");
    }
    pool = createPool({ url: DATABASE_URL, maxConnections: 12, ssl: false });
    repository = new PostgresTransactionRepository(createTransactionalDatabase(pool), {
      batchSize: 10,
    });
    logger = new RecordingLogger();
    service = new TransactionService({
      repository,
      clock: systemClock,
      ids: createUuidV7Generator(systemClock),
      logger,
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    // Synthetic user, so this only ever removes its own fixtures. Uses a direct
    // DELETE because the append-only trigger blocks it via the normal path; the
    // trigger is disabled for the duration so the table can be reset.
    await pool.query("ALTER TABLE transactions DISABLE TRIGGER transactions_append_only");
    await pool.query("DELETE FROM transactions WHERE user_id = $1", [USER_A]);
    await pool.query("ALTER TABLE transactions ENABLE TRIGGER transactions_append_only");
  });

  it("posts and reads back an entry", async () => {
    const result = await service.create(context, command(), "key-00000001");

    expect(result.replayed).toBe(false);
    const listed = await service.getByUser(context, USER_A);
    expect(listed.map((entry) => entry.id)).toEqual([result.transaction.id]);
  });

  it("resolves concurrent duplicate submissions to one entry, with no 500", async () => {
    // The original CTE returned zero rows here: ON CONFLICT saw the conflict outside
    // MVCC while the SELECT branch could not see the competitor's snapshot.
    const attempts = 12;
    const settled = await Promise.allSettled(
      Array.from({ length: attempts }, () =>
        service.create(context, command(), "key-concurrent-01"),
      ),
    );

    const fulfilled = settled.filter((outcome) => outcome.status === "fulfilled");
    const rejected = settled.filter((outcome) => outcome.status === "rejected");

    // Every rejection must be an explicit, retryable conflict — never an integrity
    // error, which is what the old 500 path produced.
    for (const outcome of rejected) {
      expect(outcome.reason).toBeInstanceOf(ConcurrentRequestError);
    }

    const created = fulfilled.filter(
      (outcome) => outcome.status === "fulfilled" && !outcome.value.replayed,
    );
    expect(created).toHaveLength(1);
    expect(fulfilled.length + rejected.length).toBe(attempts);

    const { rows } = await pool.query(
      "SELECT count(*)::int AS total FROM transactions WHERE user_id = $1 AND idempotency_key = $2",
      [USER_A, "key-concurrent-01"],
    );
    expect(rows[0]?.total).toBe(1);
  });

  it("refuses a key whose entry has been tombstoned", async () => {
    await service.create(context, command(), "key-00000002");
    await service.deleteAllForUser(context, USER_A);

    await expect(service.create(context, command(), "key-00000002")).rejects.toThrowError(
      IdempotencyKeyTombstonedError,
    );
  });

  it("tombstones in batches and reports the sweep as drained", async () => {
    for (let index = 0; index < 25; index += 1) {
      await service.create(context, command(), `key-batch-${String(index).padStart(4, "0")}`);
    }

    const result = await service.deleteAllForUser(context, USER_A);

    expect(result).toEqual({ deletedCount: 25, drained: true });
    expect(await service.getByUser(context, USER_A)).toEqual([]);
  });

  it("preserves tombstoned rows for audit", async () => {
    await service.create(context, command(), "key-00000003");
    await service.deleteAllForUser(context, USER_A);

    const { rows } = await pool.query(
      "SELECT deleted_by FROM transactions WHERE user_id = $1",
      [USER_A],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deleted_by).toBe(ACTOR_A);
  });

  it("serialises a create against a concurrent delete-all", async () => {
    await service.create(context, command(), "key-race-0001");

    const [, posted] = await Promise.all([
      service.deleteAllForUser(context, USER_A),
      service.create(context, command({ amountMinor: 500 }), "key-race-0002"),
    ]);

    // Whichever order the advisory lock imposes, the outcome must be coherent: the
    // new entry is either active or tombstoned, never partially applied.
    const active = await service.getByUser(context, USER_A);
    const { rows } = await pool.query(
      "SELECT count(*)::int AS total FROM transactions WHERE user_id = $1",
      [USER_A],
    );

    expect(rows[0]?.total).toBe(2);
    expect(active.length).toBeLessThanOrEqual(1);
    if (active.length === 1) {
      expect(active[0]?.id).toBe(posted.transaction.id);
    }
  });

  it("rejects a DELETE outright, enforcing append-only in the database", async () => {
    await service.create(context, command(), "key-00000004");

    await expect(
      pool.query("DELETE FROM transactions WHERE user_id = $1", [USER_A]),
    ).rejects.toThrowError(/append-only/);
  });

  it("rejects an unsupported currency at the database level", async () => {
    const ids = createUuidV7Generator(fixedClock(new Date("2026-08-28T10:00:00.000Z")));

    await expect(
      pool.query(
        `INSERT INTO transactions (id, user_id, amount_minor, currency, direction, idempotency_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [ids.next(), USER_A, "100", "ABC", "debit", "key-00000005", new Date().toISOString()],
      ),
    ).rejects.toThrowError();
  });

  it("rejects an amount beyond what the application can represent", async () => {
    const ids = createUuidV7Generator(systemClock);

    await expect(
      pool.query(
        `INSERT INTO transactions (id, user_id, amount_minor, currency, direction, idempotency_key, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          ids.next(),
          USER_A,
          "9007199254740993",
          "GBP",
          "debit",
          "key-00000006",
          new Date().toISOString(),
        ],
      ),
    ).rejects.toThrowError();
  });
});
