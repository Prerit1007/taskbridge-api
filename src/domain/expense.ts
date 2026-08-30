import { z } from "zod";
import { currencySchema, money, type CurrencyCode, type Money } from "./currency";
import { userIdSchema } from "./identifiers";
import { parseOrThrow } from "./parse";

/** Largest amount this service can represent exactly; the column is `BIGINT`. */
export const MAX_AMOUNT_MINOR = Number.MAX_SAFE_INTEGER;

export const MAX_DESCRIPTION_LENGTH = 500;
/** Cap on raw input before trimming, so normalisation cannot be made expensive. */
export const MAX_RAW_DESCRIPTION_LENGTH = 2_000;
export const MIN_IDEMPOTENCY_KEY_LENGTH = 8;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9:_-]+$/;

/** An expense must be split between at least two people to mean anything. */
export const MIN_PARTICIPANTS = 2;
/** Bounds the work of an equal split and the size of a single insert. */
export const MAX_PARTICIPANTS = 50;

/**
 * One participant's share of an expense. `shareMinor` is always positive: a
 * participant who is owed money is expressed by comparing balances, not by a
 * negative share.
 */
export interface ExpenseParticipant {
  readonly userId: string;
  readonly shareMinor: number;
}

/**
 * A shared expense: one payer settles the full amount, and the cost is divided
 * across `participants`.
 *
 * Append-only, like `Transaction`: once written, no field may change except the
 * `deletedAt`/`deletedBy` tombstone pair. `amountMinor` is meaningless without
 * `currency` — read them together via `moneyOf`.
 */
export interface Expense {
  readonly id: string;
  readonly payerId: string;
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
  readonly description: string | null;
  /** Sums to exactly `amountMinor`; see `splitEqually`. */
  readonly participants: readonly ExpenseParticipant[];
  readonly idempotencyKey: string;
  /** UTC ISO-8601, generated server-side. A client-supplied value is never trusted. */
  readonly createdAt: string;
  readonly deletedAt: string | null;
  /** `actorId` that tombstoned the entry. */
  readonly deletedBy: string | null;
}

/** Trims before bounding, so leading whitespace cannot change whether a value fits. */
export const expenseDescriptionSchema = z
  .string()
  .max(MAX_RAW_DESCRIPTION_LENGTH)
  .transform((value) => value.trim())
  .pipe(z.string().min(1).max(MAX_DESCRIPTION_LENGTH));

export const expenseIdempotencyKeySchema = z
  .string()
  .min(MIN_IDEMPOTENCY_KEY_LENGTH)
  .max(MAX_IDEMPOTENCY_KEY_LENGTH)
  .regex(IDEMPOTENCY_KEY_PATTERN, {
    message: "idempotency key must be alphanumeric with ':', '_' or '-'",
  });

/**
 * Allowlist for the create payload. `strictObject` rejects unknown keys outright
 * rather than ignoring them, so a typo'd or injected field is a 400 instead of a
 * silently dropped value.
 *
 * `participantIds` carries only identities: this model's split strategy is an
 * equal split (see `splitEqually`), so per-participant shares are derived, not
 * supplied by the caller.
 */
export const createExpenseCommandSchema = z.strictObject({
  payerId: userIdSchema,
  amountMinor: z.number().int().positive().max(MAX_AMOUNT_MINOR),
  currency: currencySchema,
  description: expenseDescriptionSchema.nullable().default(null),
  participantIds: z
    .array(userIdSchema)
    .min(MIN_PARTICIPANTS)
    .max(MAX_PARTICIPANTS)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: "participantIds must not contain duplicates",
    }),
});

export type CreateExpenseCommand = z.output<typeof createExpenseCommandSchema>;

export function parseCreateExpenseCommand(input: unknown): CreateExpenseCommand {
  return parseOrThrow(createExpenseCommandSchema, input, "expense payload is invalid");
}

export function parseExpenseIdempotencyKey(input: unknown): string {
  return parseOrThrow(
    expenseIdempotencyKeySchema,
    input,
    "Idempotency-Key header is missing or malformed",
  );
}

export const expenseIdSchema = z.uuid();

export function parseExpenseId(input: unknown): string {
  return parseOrThrow(expenseIdSchema, input, "expenseId is missing or malformed");
}

/**
 * Divides `total` evenly across `participantIds`, in the order given.
 *
 * Integer division only: `base` is the floor of the per-participant share, and
 * the remainder (always `< participantIds.length`) is distributed one minor
 * unit at a time to the first participants in the list. This is the foundation
 * a balance calculation relies on — shares always sum to exactly
 * `total.amountMinor`, so no split can silently lose or invent money.
 */
export function splitEqually(
  total: Money,
  participantIds: readonly string[],
): readonly ExpenseParticipant[] {
  const count = participantIds.length;
  const base = Math.trunc(total.amountMinor / count);
  const remainder = total.amountMinor % count;

  return participantIds.map((userId, index) => ({
    userId,
    shareMinor: index < remainder ? base + 1 : base,
  }));
}

/** Assembles the row to be inserted. Server-controlled fields are passed in explicitly. */
export function buildExpense(input: {
  readonly id: string;
  readonly command: CreateExpenseCommand;
  readonly idempotencyKey: string;
  readonly createdAt: string;
}): Expense {
  return {
    id: input.id,
    payerId: input.command.payerId,
    amountMinor: input.command.amountMinor,
    currency: input.command.currency,
    description: input.command.description,
    participants: splitEqually(
      money(input.command.amountMinor, input.command.currency),
      input.command.participantIds,
    ),
    idempotencyKey: input.idempotencyKey,
    createdAt: input.createdAt,
    deletedAt: null,
    deletedBy: null,
  };
}

/** The expense's total value as an inseparable amount-and-currency pair. */
export function moneyOf(expense: Expense): Money {
  return money(expense.amountMinor, expense.currency);
}

/**
 * One user's net position on this expense: positive means they are owed money
 * overall, negative means they owe it. Works whether or not the payer is also
 * a participant — the payer is credited the full amount, then debited their own
 * share if they have one.
 */
export function balanceForUser(expense: Expense, userId: string): Money {
  const paidMinor = userId === expense.payerId ? expense.amountMinor : 0;
  const owedMinor =
    expense.participants.find((participant) => participant.userId === userId)?.shareMinor ?? 0;
  return money(paidMinor - owedMinor, expense.currency);
}

/** One participant's net position, keyed by user, for every party to the expense. */
export interface ExpenseBalance {
  readonly userId: string;
  readonly balanceMinor: number;
}

/**
 * Net position for every user credited or debited by a payer settling
 * `amountMinor` and a set of participant shares — the payer and each
 * participant, collapsed to one entry each when the payer is also a
 * participant. Always sums to zero: the payer is credited the full amount and
 * every share is debited from exactly that amount, so nothing can be gained or
 * lost in the split.
 *
 * Exported separately from `netBalances` so a calculation can run against
 * shares that have not (or will never) be persisted as an `Expense` — see
 * `services/expenseBalanceService.ts`.
 */
export function netBalancesForShares(
  payerId: string,
  amountMinor: number,
  shares: readonly ExpenseParticipant[],
): readonly ExpenseBalance[] {
  const balances = new Map<string, number>();

  const credit = (userId: string, delta: number): void => {
    balances.set(userId, (balances.get(userId) ?? 0) + delta);
  };

  credit(payerId, amountMinor);
  for (const share of shares) {
    credit(share.userId, -share.shareMinor);
  }

  return [...balances.entries()].map(([userId, balanceMinor]) => ({ userId, balanceMinor }));
}

/**
 * Net position for every user touched by this expense. The foundation for
 * settling a group of expenses: summing these across expenses tells each user
 * what they owe or are owed overall.
 */
export function netBalances(expense: Expense): readonly ExpenseBalance[] {
  return netBalancesForShares(expense.payerId, expense.amountMinor, expense.participants);
}

/**
 * One comparator per caller-supplied field of `CreateExpenseCommand`.
 *
 * The mapped type is the point: adding a field to the command makes this object
 * literal incomplete and the build fails, so the idempotency fingerprint cannot
 * silently stop covering a field.
 */
type ExpenseCommandFieldComparators = {
  readonly [Field in keyof CreateExpenseCommand]: (
    existing: Expense,
    command: CreateExpenseCommand,
  ) => boolean;
};

/** Order-independent: the same people split an expense regardless of list order. */
function sameParticipantIds(existing: Expense, command: CreateExpenseCommand): boolean {
  const existingIds = existing.participants.map((participant) => participant.userId).sort();
  const commandIds = [...command.participantIds].sort();
  return (
    existingIds.length === commandIds.length &&
    existingIds.every((id, index) => id === commandIds[index])
  );
}

const EXPENSE_COMMAND_FIELD_COMPARATORS: ExpenseCommandFieldComparators = {
  payerId: (existing, command) => existing.payerId === command.payerId,
  amountMinor: (existing, command) => existing.amountMinor === command.amountMinor,
  currency: (existing, command) => existing.currency === command.currency,
  description: (existing, command) => existing.description === command.description,
  participantIds: sameParticipantIds,
};

/** Field names the idempotency fingerprint covers. Exported so a test can assert completeness. */
export const FINGERPRINTED_EXPENSE_COMMAND_FIELDS: readonly string[] = Object.keys(
  EXPENSE_COMMAND_FIELD_COMPARATORS,
);

/**
 * Whether a stored expense represents the same request as `command`. Used to
 * decide between replaying a response and rejecting a reused idempotency key.
 */
export function isSameExpenseRequest(existing: Expense, command: CreateExpenseCommand): boolean {
  return Object.values(EXPENSE_COMMAND_FIELD_COMPARATORS).every((matches) =>
    matches(existing, command),
  );
}

export function isTombstoned(expense: Expense): boolean {
  return expense.deletedAt !== null;
}
