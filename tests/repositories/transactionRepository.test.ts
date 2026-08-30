import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { ConcurrentRequestError, ValidationError } from "../../src/domain/errors";
import { parseListTransactionsOptions, type Transaction } from "../../src/domain/transaction";
import {
  RepositoryIntegrityError,
  TransientDatabaseError,
} from "../../src/repositories/errors";
import type { Database } from "../../src/repositories/pool";
import { PostgresTransactionRepository } from "../../src/repositories/transactionRepository";
import {
  ACTOR_A,
  FailingDatabase,
  StubDatabase,
  TRANSACTION_ID_1,
  USER_A,
  countResult,
  databaseRow,
  postgresError,
  rowsResult,
} from "../support/fakes";

/**
 * Compile-time check that the real `pg` types still satisfy the narrow ports. A
 * driver upgrade could otherwise break production wiring while every stub-backed
 * test below kept passing.
 */
const poolSatisfiesDatabase: Pool extends Database ? true : false = true;
const clientSatisfiesDatabase: PoolClient extends Database ? true : false = true;
void poolSatisfiesDatabase;
void clientSatisfiesDatabase;

const transaction: Transaction = {
  id: TRANSACTION_ID_1,
  userId: USER_A,
  amountMinor: 12_345,
  currency: "GBP",
  direction: "debit",
  description: "Invoice 4417",
  idempotencyKey: "key-00000001",
  createdAt: "2026-08-28T10:00:00.000Z",
  deletedAt: null,
  deletedBy: null,
};

const ADVISORY_LOCK = "pg_advisory_xact_lock";

function repositoryOver(database: StubDatabase | FailingDatabase): PostgresTransactionRepository {
  return new PostgresTransactionRepository(database);
}

describe("insertIfAbsent", () => {
  it("inserts when no row holds the key, and reports it as created", async () => {
    const database = new StubDatabase([
      countResult(1), // advisory lock
      rowsResult([]), // no existing row
      rowsResult([databaseRow()]), // insert
    ]);

    const result = await repositoryOver(database).insertIfAbsent(transaction);

    expect(result.created).toBe(true);
    expect(result.transaction).toEqual(transaction);
    expect(database.transactionCount).toBe(1);
  });

  it("takes the per-user advisory lock before reading", async () => {
    // This ordering is the fix for the snapshot race: ON CONFLICT detects conflicts
    // outside MVCC while a SELECT sees only the statement snapshot, so without the
    // lock a concurrent duplicate is neither inserted nor visible.
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([databaseRow()]),
    ]);

    await repositoryOver(database).insertIfAbsent(transaction);

    const statements = database.statements();
    const lockIndex = statements.findIndex((text) => text.includes(ADVISORY_LOCK));
    const readIndex = statements.findIndex((text) => text.includes("idempotency_key = $2"));
    const insertIndex = statements.findIndex((text) => text.includes("INSERT INTO transactions"));

    expect(lockIndex).toBe(0);
    expect(lockIndex).toBeLessThan(readIndex);
    expect(readIndex).toBeLessThan(insertIndex);
  });

  it("locks on the user id, so two users never serialise against each other", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([databaseRow()]),
    ]);

    await repositoryOver(database).insertIfAbsent(transaction);

    expect(database.queries[0]?.values[1]).toBe(USER_A);
  });

  it("runs the lock, read and insert inside one transaction", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([databaseRow()]),
    ]);

    await repositoryOver(database).insertIfAbsent(transaction);

    expect(database.transactionCount).toBe(1);
    expect(database.queries).toHaveLength(3);
  });

  it("returns the existing row without inserting when the key is taken", async () => {
    const database = new StubDatabase([countResult(1), rowsResult([databaseRow()])]);

    const result = await repositoryOver(database).insertIfAbsent(transaction);

    expect(result.created).toBe(false);
    expect(database.statements().some((text) => text.includes("INSERT INTO"))).toBe(false);
  });

  it("returns a tombstoned row rather than hiding it, leaving the decision to the service", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([
        databaseRow({
          deleted_at: new Date("2026-08-28T11:00:00.000Z"),
          deleted_by: ACTOR_A,
        }),
      ]),
    ]);

    const result = await repositoryOver(database).insertIfAbsent(transaction);

    expect(result.created).toBe(false);
    expect(result.transaction.deletedAt).toBe("2026-08-28T11:00:00.000Z");
  });

  it("does not filter tombstoned rows out of the key lookup", async () => {
    const database = new StubDatabase([countResult(1), rowsResult([databaseRow()])]);

    await repositoryOver(database).insertIfAbsent(transaction);

    const lookup = database.statements().find((text) => text.includes("idempotency_key = $2"));
    expect(lookup).not.toContain("deleted_at IS NULL");
  });

  it("passes every value as a bound parameter and the amount as an exact string", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([databaseRow()]),
    ]);

    await repositoryOver(database).insertIfAbsent(transaction);

    const insert = database.queries.find((query) => query.text.includes("INSERT INTO"));
    expect(insert?.values).toEqual([
      TRANSACTION_ID_1,
      USER_A,
      "12345",
      "GBP",
      "debit",
      "Invoice 4417",
      "key-00000001",
      "2026-08-28T10:00:00.000Z",
    ]);
    expect(insert?.text).not.toContain("12345");
  });

  it("answers 409, not 500, if the ON CONFLICT backstop swallows the insert", async () => {
    const database = new StubDatabase([countResult(1), rowsResult([]), rowsResult([])]);

    await expect(repositoryOver(database).insertIfAbsent(transaction)).rejects.toThrowError(
      ConcurrentRequestError,
    );
  });

  it("translates a unique violation into a retryable conflict", async () => {
    const database = new FailingDatabase(postgresError("23505"));

    await expect(repositoryOver(database).insertIfAbsent(transaction)).rejects.toThrowError(
      ConcurrentRequestError,
    );
  });

  it("translates an unsupported currency into a validation failure", async () => {
    const database = new FailingDatabase(postgresError("23503"));

    await expect(repositoryOver(database).insertIfAbsent(transaction)).rejects.toThrowError(
      ValidationError,
    );
  });

  it("never lets a raw driver error escape", async () => {
    const failure = Object.assign(postgresError("23505"), {
      detail: "Key (user_id, idempotency_key)=(0190a1b2, key-00000001) already exists.",
      table: "transactions",
    });
    const database = new FailingDatabase(failure);

    await expect(repositoryOver(database).insertIfAbsent(transaction)).rejects.not.toThrowError(
      /Key \(user_id/,
    );
  });
});

describe("row decoding", () => {
  async function decode(overrides: Record<string, unknown>): Promise<Transaction> {
    const database = new StubDatabase([rowsResult([databaseRow(overrides)])]);
    const [row] = await repositoryOver(database).findByUserId(
      USER_A,
      parseListTransactionsOptions(undefined),
    );
    if (row === undefined) {
      throw new Error("expected a decoded row");
    }
    return row;
  }

  async function expectRejected(overrides: Record<string, unknown>): Promise<void> {
    const database = new StubDatabase([rowsResult([databaseRow(overrides)])]);
    await expect(
      repositoryOver(database).findByUserId(USER_A, parseListTransactionsOptions(undefined)),
    ).rejects.toThrowError(RepositoryIntegrityError);
  }

  it("decodes a BIGINT string into an exact number", async () => {
    expect((await decode({ amount_minor: "9007199254740991" })).amountMinor).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it("rejects an amount too large to represent, rather than rounding it", async () => {
    await expectRejected({ amount_minor: "9007199254740993" });
  });

  it("rejects a negative amount, which would flip a debit into a credit", async () => {
    // signedMoneyOf negates a debit; a stored -500 would read back as +500.
    await expectRejected({ amount_minor: "-500" });
  });

  it("rejects a zero amount", async () => {
    await expectRejected({ amount_minor: "0" });
  });

  it.each(["ABC", "XXX", "BTC", "gbp"])("rejects the unsupported currency %s", async (currency) => {
    await expectRejected({ currency });
  });

  it("rejects a half-set tombstone", async () => {
    await expectRejected({ deleted_at: new Date("2026-08-28T11:00:00.000Z"), deleted_by: null });
  });

  it("rejects a tombstone with an actor but no timestamp", async () => {
    await expectRejected({ deleted_at: null, deleted_by: ACTOR_A });
  });

  it("accepts a complete tombstone", async () => {
    const row = await decode({
      deleted_at: new Date("2026-08-28T11:00:00.000Z"),
      deleted_by: ACTOR_A,
    });
    expect(row.deletedAt).toBe("2026-08-28T11:00:00.000Z");
    expect(row.deletedBy).toBe(ACTOR_A);
  });

  it("rejects a timestamp with no UTC offset, which would be misread as local time", async () => {
    await expectRejected({ created_at: "2026-08-28 10:00:00" });
  });

  it("accepts an offset-bearing ISO string", async () => {
    expect((await decode({ created_at: "2026-08-28T12:00:00.000+02:00" })).createdAt).toBe(
      "2026-08-28T10:00:00.000Z",
    );
  });

  it("accepts a Date, which is what pg returns for TIMESTAMPTZ", async () => {
    expect((await decode({ created_at: new Date("2026-08-28T10:00:00.000Z") })).createdAt).toBe(
      "2026-08-28T10:00:00.000Z",
    );
  });

  it("rejects an over-long description", async () => {
    await expectRejected({ description: "x".repeat(501) });
  });

  it("names the offending column without quoting the row's values", async () => {
    const database = new StubDatabase([rowsResult([databaseRow({ currency: "ABC" })])]);

    await expect(
      repositoryOver(database).findByUserId(USER_A, parseListTransactionsOptions(undefined)),
    ).rejects.toThrowError(/currency/);
  });
});

describe("findByUserId", () => {
  it("filters tombstoned rows in SQL and binds the page bounds", async () => {
    const database = new StubDatabase([rowsResult([databaseRow()])]);
    const options = parseListTransactionsOptions({ limit: "10", offset: "20" });

    const rows = await repositoryOver(database).findByUserId(USER_A, options);

    expect(rows).toEqual([transaction]);
    expect(database.queries[0]?.text).toContain("deleted_at IS NULL");
    expect(database.queries[0]?.text).toContain("ORDER BY created_at DESC, id DESC");
    expect(database.queries[0]?.values).toEqual([USER_A, 10, 20]);
  });

  it("returns an empty list when the user has no active entries", async () => {
    const database = new StubDatabase([rowsResult([])]);

    expect(
      await repositoryOver(database).findByUserId(USER_A, parseListTransactionsOptions(undefined)),
    ).toEqual([]);
  });

  it("translates a cancelled statement into a transient failure", async () => {
    const database = new FailingDatabase(postgresError("57014"));

    await expect(
      repositoryOver(database).findByUserId(USER_A, parseListTransactionsOptions(undefined)),
    ).rejects.toThrowError(TransientDatabaseError);
  });
});

describe("softDeleteAllByUserId", () => {
  const input = {
    userId: USER_A,
    deletedAt: "2026-08-28T11:00:00.000Z",
    deletedBy: ACTOR_A,
  };

  function batched(
    responses: ReturnType<typeof countResult>[],
    batchSize: number,
    maxBatches = 200,
  ): { repository: PostgresTransactionRepository; database: StubDatabase } {
    const database = new StubDatabase(responses);
    return {
      repository: new PostgresTransactionRepository(database, { batchSize, maxBatches }),
      database,
    };
  }

  it("updates only the tombstone columns and never issues a DELETE", async () => {
    const { repository, database } = batched([countResult(1), countResult(1)], 2);

    await repository.softDeleteAllByUserId(input);

    const update = database.statements().find((text) => text.includes("UPDATE transactions"));
    expect(update).toContain("SET deleted_at = $2, deleted_by = $3");
    expect(update).toContain("deleted_at IS NULL");
    expect(database.statements().some((text) => text.includes("DELETE"))).toBe(false);
  });

  it("locks the user before each batch", async () => {
    const { repository, database } = batched([countResult(1), countResult(1)], 2);

    await repository.softDeleteAllByUserId(input);

    expect(database.statements()[0]).toContain(ADVISORY_LOCK);
  });

  it("bounds each statement with a LIMIT so it cannot exceed the statement timeout", async () => {
    const { repository, database } = batched([countResult(1), countResult(1)], 2);

    await repository.softDeleteAllByUserId(input);

    const update = database.queries.find((query) => query.text.includes("UPDATE transactions"));
    expect(update?.text).toContain("LIMIT $4");
    expect(update?.values).toEqual([USER_A, input.deletedAt, ACTOR_A, 2]);
  });

  it("sums full batches and reports the sweep as drained", async () => {
    const { repository, database } = batched(
      [
        countResult(1), // lock
        countResult(2), // full batch
        countResult(1),
        countResult(2), // full batch
        countResult(1),
        countResult(1), // partial batch -> done
      ],
      2,
    );

    expect(await repository.softDeleteAllByUserId(input)).toEqual({
      deletedCount: 5,
      drained: true,
    });
    expect(database.transactionCount).toBe(3);
  });

  it("commits each batch separately, so progress is durable", async () => {
    const { repository, database } = batched(
      [countResult(1), countResult(2), countResult(1), countResult(0)],
      2,
    );

    await repository.softDeleteAllByUserId(input);

    expect(database.transactionCount).toBe(2);
  });

  it("stops at the batch ceiling and reports the sweep as incomplete", async () => {
    const { repository } = batched(
      [countResult(1), countResult(2), countResult(1), countResult(2)],
      2,
      2,
    );

    expect(await repository.softDeleteAllByUserId(input)).toEqual({
      deletedCount: 4,
      drained: false,
    });
  });

  it("finishes immediately when the user has no active entries", async () => {
    const { repository, database } = batched([countResult(1), countResult(0)], 500);

    expect(await repository.softDeleteAllByUserId(input)).toEqual({
      deletedCount: 0,
      drained: true,
    });
    expect(database.transactionCount).toBe(1);
  });

  it("treats a null rowCount as zero affected rows", async () => {
    const { repository } = batched([countResult(1), countResult(null)], 500);

    expect(await repository.softDeleteAllByUserId(input)).toEqual({
      deletedCount: 0,
      drained: true,
    });
  });

  it("translates a deadlock into a transient failure", async () => {
    const database = new FailingDatabase(postgresError("40P01"));

    await expect(
      new PostgresTransactionRepository(database).softDeleteAllByUserId(input),
    ).rejects.toThrowError(TransientDatabaseError);
  });
});
