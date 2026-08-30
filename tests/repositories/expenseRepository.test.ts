import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import { ConcurrentRequestError, ValidationError } from "../../src/domain/errors";
import { PostgresExpenseRepository } from "../../src/repositories/expenseRepository";
import { RepositoryIntegrityError, TransientDatabaseError } from "../../src/repositories/errors";
import type { Database } from "../../src/repositories/pool";
import {
  ACTOR_A,
  EXPENSE_ID_1,
  FailingDatabase,
  StubDatabase,
  USER_A,
  USER_B,
  countResult,
  expenseHeaderRow,
  expenseParticipantRow,
  postgresError,
  rowsResult,
} from "../support/fakes";
import type { Expense } from "../../src/domain/expense";

/**
 * Compile-time check that the real `pg` types still satisfy the narrow ports. A
 * driver upgrade could otherwise break production wiring while every stub-backed
 * test below kept passing.
 */
const poolSatisfiesDatabase: Pool extends Database ? true : false = true;
const clientSatisfiesDatabase: PoolClient extends Database ? true : false = true;
void poolSatisfiesDatabase;
void clientSatisfiesDatabase;

const expense: Expense = {
  id: EXPENSE_ID_1,
  payerId: USER_A,
  amountMinor: 10_000,
  currency: "GBP",
  description: "Dinner at Dishoom",
  participants: [
    { userId: USER_A, shareMinor: 5_000 },
    { userId: USER_B, shareMinor: 5_000 },
  ],
  idempotencyKey: "key-00000001",
  createdAt: "2026-08-28T10:00:00.000Z",
  deletedAt: null,
  deletedBy: null,
};

const ADVISORY_LOCK = "pg_advisory_xact_lock";

function repositoryOver(database: StubDatabase | FailingDatabase): PostgresExpenseRepository {
  return new PostgresExpenseRepository(database);
}

describe("insertWithParticipantsIfAbsent", () => {
  it("inserts the header and every participant, and reports it as created", async () => {
    const database = new StubDatabase([
      countResult(1), // advisory lock
      rowsResult([]), // no existing row
      rowsResult([expenseHeaderRow()]), // header insert
      countResult(2), // participant insert
    ]);

    const result = await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    expect(result.created).toBe(true);
    expect(result.expense).toEqual(expense);
    expect(database.transactionCount).toBe(1);
  });

  it("takes the per-payer advisory lock before reading", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([expenseHeaderRow()]),
      countResult(2),
    ]);

    await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    const statements = database.statements();
    const lockIndex = statements.findIndex((text) => text.includes(ADVISORY_LOCK));
    const readIndex = statements.findIndex((text) => text.includes("idempotency_key = $2"));
    const insertIndex = statements.findIndex((text) => text.includes("INSERT INTO expenses"));

    expect(lockIndex).toBe(0);
    expect(lockIndex).toBeLessThan(readIndex);
    expect(readIndex).toBeLessThan(insertIndex);
  });

  it("locks on the payer id, so two payers never serialise against each other", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([expenseHeaderRow()]),
      countResult(2),
    ]);

    await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    expect(database.queries[0]?.values[1]).toBe(USER_A);
  });

  it("runs the lock, read, header insert and participant insert inside one transaction", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([expenseHeaderRow()]),
      countResult(2),
    ]);

    await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    expect(database.transactionCount).toBe(1);
    expect(database.queries).toHaveLength(4);
  });

  it("inserts one parameterized row per participant in a single statement", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([expenseHeaderRow()]),
      countResult(2),
    ]);

    await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    const participantInsert = database.queries.find((query) =>
      query.text.includes("INSERT INTO expense_participants"),
    );
    expect(participantInsert?.values).toEqual([
      EXPENSE_ID_1,
      USER_A,
      "5000",
      EXPENSE_ID_1,
      USER_B,
      "5000",
    ]);
    expect(participantInsert?.text).not.toContain("5000");
  });

  it("returns the existing expense without inserting when the key is taken", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([expenseHeaderRow()]),
      rowsResult([expenseParticipantRow({ user_id: USER_A }), expenseParticipantRow({ user_id: USER_B })]),
    ]);

    const result = await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    expect(result.created).toBe(false);
    expect(database.statements().some((text) => text.includes("INSERT INTO"))).toBe(false);
  });

  it("returns a tombstoned row rather than hiding it, leaving the decision to the service", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([
        expenseHeaderRow({
          deleted_at: new Date("2026-08-28T11:00:00.000Z"),
          deleted_by: ACTOR_A,
        }),
      ]),
      rowsResult([expenseParticipantRow()]),
    ]);

    const result = await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    expect(result.created).toBe(false);
    expect(result.expense.deletedAt).toBe("2026-08-28T11:00:00.000Z");
  });

  it("does not filter tombstoned rows out of the key lookup", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([expenseHeaderRow()]),
      rowsResult([expenseParticipantRow()]),
    ]);

    await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    const lookup = database.statements().find((text) => text.includes("idempotency_key = $2"));
    expect(lookup).not.toContain("deleted_at IS NULL");
  });

  it("passes the header amount as an exact bound-parameter string", async () => {
    const database = new StubDatabase([
      countResult(1),
      rowsResult([]),
      rowsResult([expenseHeaderRow()]),
      countResult(2),
    ]);

    await repositoryOver(database).insertWithParticipantsIfAbsent(expense);

    const insert = database.queries.find((query) => query.text.includes("INSERT INTO expenses"));
    expect(insert?.values).toEqual([
      EXPENSE_ID_1,
      USER_A,
      "10000",
      "GBP",
      "Dinner at Dishoom",
      "key-00000001",
      "2026-08-28T10:00:00.000Z",
    ]);
    expect(insert?.text).not.toContain("10000");
  });

  it("answers 409, not 500, if the ON CONFLICT backstop swallows the insert", async () => {
    const database = new StubDatabase([countResult(1), rowsResult([]), rowsResult([])]);

    await expect(
      repositoryOver(database).insertWithParticipantsIfAbsent(expense),
    ).rejects.toThrowError(ConcurrentRequestError);
  });

  it("translates a unique violation into a retryable conflict", async () => {
    const database = new FailingDatabase(postgresError("23505"));

    await expect(
      repositoryOver(database).insertWithParticipantsIfAbsent(expense),
    ).rejects.toThrowError(ConcurrentRequestError);
  });

  it("translates an unsupported currency into a validation failure", async () => {
    const database = new FailingDatabase(postgresError("23503"));

    await expect(
      repositoryOver(database).insertWithParticipantsIfAbsent(expense),
    ).rejects.toThrowError(ValidationError);
  });

  it("never lets a raw driver error escape", async () => {
    const failure = Object.assign(postgresError("23505"), {
      detail: "Key (payer_id, idempotency_key)=(0190a1b2, key-00000001) already exists.",
      table: "expenses",
    });
    const database = new FailingDatabase(failure);

    await expect(
      repositoryOver(database).insertWithParticipantsIfAbsent(expense),
    ).rejects.not.toThrowError(/Key \(payer_id/);
  });
});

describe("findById", () => {
  it("returns null when no row matches", async () => {
    const database = new StubDatabase([rowsResult([])]);

    expect(await repositoryOver(database).findById(EXPENSE_ID_1)).toBeNull();
  });

  it("loads the header and its participants together", async () => {
    const database = new StubDatabase([
      rowsResult([expenseHeaderRow()]),
      rowsResult([
        expenseParticipantRow({ user_id: USER_A, share_minor: "5000" }),
        expenseParticipantRow({ user_id: USER_B, share_minor: "5000" }),
      ]),
    ]);

    expect(await repositoryOver(database).findById(EXPENSE_ID_1)).toEqual(expense);
  });

  it("returns a tombstoned expense rather than hiding it", async () => {
    const database = new StubDatabase([
      rowsResult([
        expenseHeaderRow({
          deleted_at: new Date("2026-08-28T11:00:00.000Z"),
          deleted_by: ACTOR_A,
        }),
      ]),
      rowsResult([expenseParticipantRow()]),
    ]);

    const result = await repositoryOver(database).findById(EXPENSE_ID_1);
    expect(result?.deletedAt).toBe("2026-08-28T11:00:00.000Z");
  });

  it("translates a cancelled statement into a transient failure", async () => {
    const database = new FailingDatabase(postgresError("57014"));

    await expect(repositoryOver(database).findById(EXPENSE_ID_1)).rejects.toThrowError(
      TransientDatabaseError,
    );
  });

  describe("row decoding", () => {
    async function decode(overrides: Record<string, unknown>): Promise<Expense> {
      const database = new StubDatabase([
        rowsResult([expenseHeaderRow(overrides)]),
        rowsResult([expenseParticipantRow()]),
      ]);
      const result = await repositoryOver(database).findById(EXPENSE_ID_1);
      if (result === null) {
        throw new Error("expected a decoded row");
      }
      return result;
    }

    async function expectRejected(overrides: Record<string, unknown>): Promise<void> {
      const database = new StubDatabase([
        rowsResult([expenseHeaderRow(overrides)]),
        rowsResult([expenseParticipantRow()]),
      ]);
      await expect(repositoryOver(database).findById(EXPENSE_ID_1)).rejects.toThrowError(
        RepositoryIntegrityError,
      );
    }

    it("decodes a BIGINT string into an exact number", async () => {
      expect((await decode({ amount_minor: "9007199254740991" })).amountMinor).toBe(
        Number.MAX_SAFE_INTEGER,
      );
    });

    it("rejects an amount too large to represent, rather than rounding it", async () => {
      await expectRejected({ amount_minor: "9007199254740993" });
    });

    it("rejects a negative amount", async () => {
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

    it("rejects an over-long description", async () => {
      await expectRejected({ description: "x".repeat(501) });
    });

    it("names the offending column without quoting the row's values", async () => {
      const database = new StubDatabase([
        rowsResult([expenseHeaderRow({ currency: "ABC" })]),
        rowsResult([expenseParticipantRow()]),
      ]);

      await expect(repositoryOver(database).findById(EXPENSE_ID_1)).rejects.toThrowError(
        /currency/,
      );
    });

    it("rejects a non-positive participant share", async () => {
      const database = new StubDatabase([
        rowsResult([expenseHeaderRow()]),
        rowsResult([expenseParticipantRow({ share_minor: "0" })]),
      ]);

      await expect(repositoryOver(database).findById(EXPENSE_ID_1)).rejects.toThrowError(
        RepositoryIntegrityError,
      );
    });
  });
});
