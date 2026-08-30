import type { Request } from "express";
import type { CurrencyCode } from "../../src/domain/currency";
import { UnauthenticatedError } from "../../src/domain/errors";
import type { Expense } from "../../src/domain/expense";
import type { IdGenerator } from "../../src/domain/id";
import type { LogFields, Logger } from "../../src/domain/logger";
import type { AuthContext } from "../../src/domain/requestContext";
import type { ListTransactionsOptions, Transaction } from "../../src/domain/transaction";
import type { Authenticator } from "../../src/middleware/authenticate";
import type {
  ExpenseRepository,
  InsertExpenseResult,
} from "../../src/repositories/expenseRepository";
import type { Database, QueryResultLike, TransactionalDatabase } from "../../src/repositories/pool";
import type {
  InsertResult,
  SoftDeleteResult,
  TransactionRepository,
} from "../../src/repositories/transactionRepository";

/** Synthetic identifiers. Never use real customer data in tests or fixtures. */
export const USER_A = "0190a1b2-c3d4-7e00-8f00-000000000001";
export const USER_B = "0190a1b2-c3d4-7e00-8f00-000000000002";
export const ACTOR_A = "0190a1b2-c3d4-7e00-8f00-0000000000aa";
export const ACTOR_ADMIN = "0190a1b2-c3d4-7e00-8f00-0000000000bb";

/**
 * Ascending pool of synthetic transaction ids. Ascending matters: real ids are
 * UUIDv7, so id order tracks insertion order and the ordering assertions mean
 * something.
 */
export const ID_POOL: readonly string[] = Array.from(
  { length: 24 },
  (_unused, index) =>
    `0190a1b2-c3d4-7e00-8f00-0000000000${(index + 1).toString(16).padStart(2, "f")}`,
);

export const TRANSACTION_ID_1 = "0190a1b2-c3d4-7e00-8f00-0000000000f1";
export const TRANSACTION_ID_2 = "0190a1b2-c3d4-7e00-8f00-0000000000f2";
export const TRANSACTION_ID_3 = "0190a1b2-c3d4-7e00-8f00-0000000000f3";

export const EXPENSE_ID_1 = "0190a1b2-c3d4-7e00-8f00-0000000000e1";
export const EXPENSE_ID_2 = "0190a1b2-c3d4-7e00-8f00-0000000000e2";

export const DEFAULT_CURRENCY: CurrencyCode = "GBP";

/**
 * In-memory stand-in for `PostgresTransactionRepository`, mirroring the behaviour
 * the SQL relies on: writes for a user are serialized, the (userId, idempotencyKey)
 * pair is unique *including* tombstoned rows, reads skip tombstoned rows, and
 * ordering is newest-first.
 *
 * This is a test double for the repository port. It is not a persistence
 * implementation and must not be used outside `tests/`.
 */
export class FakeTransactionRepository implements TransactionRepository {
  private readonly rows = new Map<string, Transaction>();

  /** Set to run just before a create commits, to simulate an interleaving writer. */
  onBeforeInsert?: () => Promise<void> | void;

  constructor(private readonly batchSize = 500) {}

  async insertIfAbsent(transaction: Transaction): Promise<InsertResult> {
    // Matches the unique index, which is total: a tombstoned row still holds its key.
    const existing = [...this.rows.values()].find(
      (row) =>
        row.userId === transaction.userId && row.idempotencyKey === transaction.idempotencyKey,
    );
    if (existing !== undefined) {
      return { transaction: existing, created: false };
    }

    if (this.onBeforeInsert !== undefined) {
      await this.onBeforeInsert();
    }

    this.rows.set(transaction.id, transaction);
    return { transaction, created: true };
  }

  findByUserId(userId: string, options: ListTransactionsOptions): Promise<readonly Transaction[]> {
    const matching = [...this.rows.values()]
      .filter((row) => row.userId === userId && row.deletedAt === null)
      .sort((left, right) => {
        const byCreatedAt = right.createdAt.localeCompare(left.createdAt);
        return byCreatedAt !== 0 ? byCreatedAt : right.id.localeCompare(left.id);
      });

    return Promise.resolve(matching.slice(options.offset, options.offset + options.limit));
  }

  softDeleteAllByUserId(input: {
    readonly userId: string;
    readonly deletedAt: string;
    readonly deletedBy: string;
  }): Promise<SoftDeleteResult> {
    let deletedCount = 0;
    for (const [id, row] of this.rows) {
      if (row.userId !== input.userId || row.deletedAt !== null) {
        continue;
      }
      if (deletedCount >= this.batchSize) {
        return Promise.resolve({ deletedCount, drained: false });
      }
      this.rows.set(id, { ...row, deletedAt: input.deletedAt, deletedBy: input.deletedBy });
      deletedCount += 1;
    }
    return Promise.resolve({ deletedCount, drained: true });
  }

  /** Test-only view of every row, including tombstoned ones. */
  allRows(): readonly Transaction[] {
    return [...this.rows.values()];
  }
}

/** Every method rejects, to exercise the boundary's 5xx path. */
export class ThrowingTransactionRepository implements TransactionRepository {
  constructor(private readonly failure: unknown) {}

  insertIfAbsent(): Promise<InsertResult> {
    return Promise.reject(this.failure);
  }

  findByUserId(): Promise<readonly Transaction[]> {
    return Promise.reject(this.failure);
  }

  softDeleteAllByUserId(): Promise<SoftDeleteResult> {
    return Promise.reject(this.failure);
  }
}

/**
 * In-memory stand-in for `PostgresExpenseRepository`, mirroring the behaviour
 * the SQL relies on: the (payerId, idempotencyKey) pair is unique *including*
 * tombstoned rows, and `findById` returns tombstoned rows unfiltered so the
 * service can decide what that means.
 *
 * This is a test double for the repository port. It is not a persistence
 * implementation and must not be used outside `tests/`.
 */
export class FakeExpenseRepository implements ExpenseRepository {
  private readonly rows = new Map<string, Expense>();

  async insertWithParticipantsIfAbsent(expense: Expense): Promise<InsertExpenseResult> {
    const existing = [...this.rows.values()].find(
      (row) => row.payerId === expense.payerId && row.idempotencyKey === expense.idempotencyKey,
    );
    if (existing !== undefined) {
      return { expense: existing, created: false };
    }

    this.rows.set(expense.id, expense);
    return { expense, created: true };
  }

  findById(id: string): Promise<Expense | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  /** Test-only view of every row, including tombstoned ones. */
  allRows(): readonly Expense[] {
    return [...this.rows.values()];
  }

  /** Test-only: simulates a prior deletion, since this repository has no delete path of its own. */
  tombstone(id: string, deletedAt: string, deletedBy: string): void {
    const existing = this.rows.get(id);
    if (existing === undefined) {
      throw new Error(`no expense ${id} to tombstone`);
    }
    this.rows.set(id, { ...existing, deletedAt, deletedBy });
  }
}

/** Every method rejects, to exercise the boundary's 5xx path. */
export class ThrowingExpenseRepository implements ExpenseRepository {
  constructor(private readonly failure: unknown) {}

  insertWithParticipantsIfAbsent(): Promise<InsertExpenseResult> {
    return Promise.reject(this.failure);
  }

  findById(): Promise<Expense | null> {
    return Promise.reject(this.failure);
  }
}

export interface RecordedQuery {
  readonly text: string;
  readonly values: readonly unknown[];
}

/**
 * Stands in for `pg` so SQL text, parameter lists, transaction boundaries and the
 * row-decoding path can be asserted without a live database.
 *
 * It does not execute SQL: `responses` is a queue consumed in order, one entry per
 * `query` call. The statements themselves are covered by the integration suite.
 */
export class StubDatabase implements TransactionalDatabase {
  readonly queries: RecordedQuery[] = [];
  /** Incremented per `transaction()` call, so nesting and batching are observable. */
  transactionCount = 0;

  constructor(private readonly responses: QueryResultLike[] = []) {}

  query(text: string, values?: unknown[]): Promise<QueryResultLike> {
    this.queries.push({ text, values: values ?? [] });
    const next = this.responses.shift();
    return Promise.resolve(next ?? { rows: [], rowCount: 0 });
  }

  transaction<T>(run: (database: Database) => Promise<T>): Promise<T> {
    this.transactionCount += 1;
    return run(this);
  }

  /** SQL text of every recorded statement, for order-sensitive assertions. */
  statements(): readonly string[] {
    return this.queries.map((query) => query.text);
  }
}

/** A database whose every `query` rejects, for error-translation tests. */
export class FailingDatabase implements TransactionalDatabase {
  constructor(private readonly failure: unknown) {}

  query(): Promise<QueryResultLike> {
    return Promise.reject(this.failure);
  }

  transaction<T>(run: (database: Database) => Promise<T>): Promise<T> {
    return run(this);
  }
}

/** A row exactly as `pg` hands it back: snake_case, BIGINT as a string, Date timestamps. */
export function databaseRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: TRANSACTION_ID_1,
    user_id: USER_A,
    amount_minor: "12345",
    currency: "GBP",
    direction: "debit",
    description: "Invoice 4417",
    idempotency_key: "key-00000001",
    created_at: new Date("2026-08-28T10:00:00.000Z"),
    deleted_at: null,
    deleted_by: null,
    ...overrides,
  };
}

/** An expense header row exactly as `pg` hands it back. */
export function expenseHeaderRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: EXPENSE_ID_1,
    payer_id: USER_A,
    amount_minor: "10000",
    currency: "GBP",
    description: "Dinner at Dishoom",
    idempotency_key: "key-00000001",
    created_at: new Date("2026-08-28T10:00:00.000Z"),
    deleted_at: null,
    deleted_by: null,
    ...overrides,
  };
}

/** An expense_participants row exactly as `pg` hands it back. */
export function expenseParticipantRow(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    user_id: USER_A,
    share_minor: "5000",
    ...overrides,
  };
}

export function rowsResult(rows: readonly unknown[]): QueryResultLike {
  return { rows: [...rows], rowCount: rows.length };
}

export function countResult(rowCount: number | null): QueryResultLike {
  return { rows: [], rowCount };
}

export interface RecordedLine {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly fields: LogFields;
  readonly message: string;
}

/** Captures log lines so tests can assert on the audit trail. */
export class RecordingLogger implements Logger {
  /** Shared with every child logger, so the root sees all lines. */
  readonly lines: RecordedLine[];

  constructor(
    private readonly bound: LogFields = {},
    lines: RecordedLine[] = [],
  ) {
    this.lines = lines;
  }

  debug(fields: LogFields, message: string): void {
    this.write("debug", fields, message);
  }

  info(fields: LogFields, message: string): void {
    this.write("info", fields, message);
  }

  warn(fields: LogFields, message: string): void {
    this.write("warn", fields, message);
  }

  error(fields: LogFields, message: string): void {
    this.write("error", fields, message);
  }

  child(fields: LogFields): Logger {
    return new RecordingLogger({ ...this.bound, ...fields }, this.lines);
  }

  messages(): readonly string[] {
    return this.lines.map((line) => line.message);
  }

  find(message: string): RecordedLine | undefined {
    return this.lines.find((line) => line.message === message);
  }

  private write(level: RecordedLine["level"], fields: LogFields, message: string): void {
    this.lines.push({ level, fields: { ...this.bound, ...fields }, message });
  }
}

/** Returns a fixed identity; the unit under test is the route, not token parsing. */
export function stubAuthenticator(actor: AuthContext): Authenticator {
  return { authenticate: () => Promise.resolve(actor) };
}

/** Rejects every request, to exercise the 401 path. */
export function rejectingAuthenticator(): Authenticator {
  return {
    authenticate: () => Promise.reject(new UnauthenticatedError("no credentials presented")),
  };
}

/** Returns an identity that fails validation, to exercise the malformed-actor path. */
export function malformedAuthenticator(actor: {
  readonly actorId: string;
  readonly userId: string;
  readonly scopes: readonly string[];
}): Authenticator {
  return { authenticate: (_req: Request) => Promise.resolve(actor) };
}

export function authContext(overrides: Partial<AuthContext> = {}): AuthContext {
  return { actorId: ACTOR_A, userId: USER_A, scopes: [], ...overrides };
}

/**
 * Never exhausts, unlike `sequenceIdGenerator`. Used for correlation ids, where a
 * test making several requests should not have to size a pool.
 */
export function countingIdGenerator(prefix = "corr"): IdGenerator {
  let issued = 0;
  return {
    next: (): string => {
      issued += 1;
      return `${prefix}-${issued}`;
    },
  };
}

/** An error shaped like one from `pg`: a plain Error carrying a SQLSTATE `code`. */
export function postgresError(code: string, message = "database rejected the statement"): Error {
  return Object.assign(new Error(message), { code });
}

/** An error shaped like an `express.json()` rejection, which carries a `type`. */
export function bodyParserError(type: string, message = "body parse failed"): Error {
  return Object.assign(new Error(message), { type });
}
