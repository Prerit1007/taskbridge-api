import { z } from "zod";
import { CURRENCY_CODES } from "../domain/currency";
import { ConcurrentRequestError } from "../domain/errors";
import { MAX_DESCRIPTION_LENGTH, type Expense, type ExpenseParticipant } from "../domain/expense";
import { RepositoryIntegrityError } from "./errors";
import type { Database, TransactionalDatabase } from "./pool";
import { toRepositoryError } from "./postgresErrors";

export interface InsertExpenseResult {
  readonly expense: Expense;
  /**
   * `false` when a row already existed for this (payerId, idempotencyKey). The
   * row may be tombstoned — deciding what that means is the service's job, not
   * this layer's.
   */
  readonly created: boolean;
}

export interface ExpenseRepository {
  /**
   * Inserts the expense and its participants unless its (payerId,
   * idempotencyKey) pair is already taken, in which case the existing expense
   * is returned with `created: false`.
   */
  insertWithParticipantsIfAbsent(expense: Expense): Promise<InsertExpenseResult>;

  /** A single expense by id, tombstoned or not. `null` when no row matches. */
  findById(id: string): Promise<Expense | null>;
}

/**
 * Arbitrary but permanently fixed namespace for this module's advisory locks,
 * distinct from `transactionRepository`'s so the two subsystems cannot collide.
 */
const ADVISORY_LOCK_NAMESPACE = 20_260_829;

/**
 * `BIGINT` arrives from `pg` as a string so that values beyond 2^53 are not
 * mangled in transit. Converting here is the one place precision could be
 * lost, so anything outside the safe-integer range is rejected instead of
 * rounded.
 */
const positiveBigintFromDatabase = z
  .union([
    z
      .string()
      .regex(/^\d+$/, { message: "value must be a non-negative integer string" })
      .transform((value) => Number(value)),
    z.number(),
  ])
  .refine((value) => Number.isSafeInteger(value), {
    message: "value is outside the safe integer range",
  })
  .refine((value) => value > 0, { message: "value must be strictly positive" });

/**
 * A timestamp string without an explicit offset is parsed by V8 as *local*
 * time, which would silently shift an audit timestamp by the host's UTC
 * offset. Only a `Date` (what `pg` returns for `TIMESTAMPTZ`) or an
 * offset-bearing ISO-8601 string is accepted.
 */
const ISO_8601_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:?\d{2})$/;

const timestampFromDatabase = z
  .union([
    z.date(),
    z
      .string()
      .regex(ISO_8601_WITH_OFFSET, {
        message: "timestamp must carry an explicit UTC offset",
      })
      .transform((value) => new Date(value)),
  ])
  .refine((value) => !Number.isNaN(value.getTime()), { message: "timestamp is not a valid date" })
  .transform((value) => value.toISOString());

/** Non-strict: extra columns added by a later migration are ignored, not fatal. */
const expenseHeaderColumnsSchema = z.object({
  id: z.uuid(),
  payer_id: z.uuid(),
  amount_minor: positiveBigintFromDatabase,
  currency: z.enum(CURRENCY_CODES),
  description: z.string().max(MAX_DESCRIPTION_LENGTH).nullable(),
  idempotency_key: z.string(),
  created_at: timestampFromDatabase,
  deleted_at: timestampFromDatabase.nullable(),
  deleted_by: z.uuid().nullable(),
});

type ExpenseHeaderColumns = z.output<typeof expenseHeaderColumnsSchema>;

/**
 * The database has a matching `CHECK`, but re-asserting it here keeps a
 * half-tombstoned row from decoding into an `Expense` that reports itself
 * deleted with no record of who deleted it.
 */
function tombstoneIsComplete(row: {
  readonly deleted_at: string | null;
  readonly deleted_by: string | null;
}): boolean {
  return (row.deleted_at === null) === (row.deleted_by === null);
}

const TOMBSTONE_ISSUE = {
  message: "deleted_at and deleted_by must be set together",
  path: ["deleted_at"],
};

const expenseHeaderRowSchema = expenseHeaderColumnsSchema.refine(
  tombstoneIsComplete,
  TOMBSTONE_ISSUE,
);

const participantRowSchema = z.object({
  user_id: z.uuid(),
  share_minor: positiveBigintFromDatabase,
});

const HEADER_COLUMNS =
  "id, payer_id, amount_minor, currency, description, idempotency_key, created_at, deleted_at, deleted_by";

function toExpense(header: ExpenseHeaderColumns, participants: readonly ExpenseParticipant[]): Expense {
  return {
    id: header.id,
    payerId: header.payer_id,
    amountMinor: header.amount_minor,
    currency: header.currency,
    description: header.description,
    participants,
    idempotencyKey: header.idempotency_key,
    createdAt: header.created_at,
    deletedAt: header.deleted_at,
    deletedBy: header.deleted_by,
  };
}

function parseHeaderRow(row: unknown): ExpenseHeaderColumns {
  const result = expenseHeaderRowSchema.safeParse(row);
  if (!result.success) {
    const columns = [
      ...new Set(result.error.issues.map((issue) => issue.path.map(String).join("."))),
    ];
    // Column names only. A row's values may be customer data.
    throw new RepositoryIntegrityError(
      `expenses row failed validation for column(s): ${columns.join(", ")}`,
    );
  }
  return result.data;
}

function parseParticipantRow(row: unknown): ExpenseParticipant {
  const result = participantRowSchema.safeParse(row);
  if (!result.success) {
    const columns = [
      ...new Set(result.error.issues.map((issue) => issue.path.map(String).join("."))),
    ];
    throw new RepositoryIntegrityError(
      `expense_participants row failed validation for column(s): ${columns.join(", ")}`,
    );
  }
  return { userId: result.data.user_id, shareMinor: result.data.share_minor };
}

/**
 * PostgreSQL-backed store for the append-only shared-expense ledger.
 *
 * Every statement is parameterized; no value is ever concatenated into SQL.
 * The tables' triggers reject a `DELETE` outright and reject an `UPDATE` of
 * any column but the tombstone pair on `expenses` (and any update at all on
 * `expense_participants`), so the append-only invariant holds even against
 * code that tries to break it.
 *
 * Writes for a given payer are serialized by a per-payer advisory lock, for
 * the same reason `transactionRepository` needs one: `ON CONFLICT` detects a
 * conflict outside MVCC while a `SELECT` in the same statement sees only the
 * statement snapshot, so without the lock a concurrent duplicate could be
 * neither inserted nor visible.
 */
export class PostgresExpenseRepository implements ExpenseRepository {
  constructor(private readonly database: TransactionalDatabase) {}

  async insertWithParticipantsIfAbsent(expense: Expense): Promise<InsertExpenseResult> {
    try {
      return await this.database.transaction(async (database) => {
        // Serialize every write for this payer before reading, so the
        // read-then-write below cannot interleave with a competing request.
        await this.lockPayer(database, expense.payerId);

        const existing = await this.findByIdempotencyKey(
          database,
          expense.payerId,
          expense.idempotencyKey,
        );
        if (existing !== null) {
          return { expense: existing, created: false };
        }

        return { expense: await this.insert(database, expense), created: true };
      });
    } catch (error: unknown) {
      throw toRepositoryError(error);
    }
  }

  async findById(id: string): Promise<Expense | null> {
    try {
      const result = await this.database.query(
        `SELECT ${HEADER_COLUMNS} FROM expenses WHERE id = $1`,
        [id],
      );
      const [row] = result.rows;
      if (row === undefined) {
        return null;
      }

      const header = parseHeaderRow(row);
      const participants = await this.loadParticipants(this.database, header.id);
      return toExpense(header, participants);
    } catch (error: unknown) {
      throw toRepositoryError(error);
    }
  }

  /**
   * Transaction-scoped advisory lock keyed on the payer. Released
   * automatically at COMMIT or ROLLBACK. `hashtext` collisions between two
   * payers only cause occasional harmless serialization.
   */
  private async lockPayer(database: Database, payerId: string): Promise<void> {
    await database.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
      ADVISORY_LOCK_NAMESPACE,
      payerId,
    ]);
  }

  /** Deliberately unfiltered by `deleted_at`: the service decides what a tombstone means. */
  private async findByIdempotencyKey(
    database: Database,
    payerId: string,
    idempotencyKey: string,
  ): Promise<Expense | null> {
    const result = await database.query(
      `SELECT ${HEADER_COLUMNS} FROM expenses WHERE payer_id = $1 AND idempotency_key = $2`,
      [payerId, idempotencyKey],
    );
    const [row] = result.rows;
    if (row === undefined) {
      return null;
    }

    const header = parseHeaderRow(row);
    const participants = await this.loadParticipants(database, header.id);
    return toExpense(header, participants);
  }

  private async loadParticipants(
    database: Database,
    expenseId: string,
  ): Promise<readonly ExpenseParticipant[]> {
    const result = await database.query(
      "SELECT user_id, share_minor FROM expense_participants WHERE expense_id = $1 ORDER BY user_id",
      [expenseId],
    );
    return result.rows.map((row) => parseParticipantRow(row));
  }

  private async insert(database: Database, expense: Expense): Promise<Expense> {
    const headerText = `
      INSERT INTO expenses (
        id, payer_id, amount_minor, currency, description, idempotency_key, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (payer_id, idempotency_key) DO NOTHING
      RETURNING ${HEADER_COLUMNS}
    `;

    const headerResult = await database.query(headerText, [
      expense.id,
      expense.payerId,
      // Sent as a string so the driver hands BIGINT an exact value.
      String(expense.amountMinor),
      expense.currency,
      expense.description,
      expense.idempotencyKey,
      expense.createdAt,
    ]);

    const [headerRow] = headerResult.rows;
    if (headerRow === undefined) {
      // Backstop only: the advisory lock should have prevented a competing
      // insert. A 409 is still the honest answer — a retry will observe and
      // replay the winner.
      throw new ConcurrentRequestError(
        "a competing request inserted this idempotency key; retry to replay it",
      );
    }

    const participantValues: unknown[] = [];
    const participantRows = expense.participants
      .map((participant, index) => {
        const base = index * 3;
        participantValues.push(expense.id, participant.userId, String(participant.shareMinor));
        return `($${base + 1}, $${base + 2}, $${base + 3})`;
      })
      .join(", ");

    await database.query(
      `INSERT INTO expense_participants (expense_id, user_id, share_minor) VALUES ${participantRows}`,
      participantValues,
    );

    return toExpense(parseHeaderRow(headerRow), expense.participants);
  }
}
