/**
 * Domain error codes. These are part of the public API contract: they appear in
 * `{ error: { code } }` response bodies, so renaming one is a breaking change.
 * Every code must have a status and a client-facing message in
 * [src/http/errorMapping.ts](../http/errorMapping.ts) — that mapping is exhaustive,
 * so adding a code here without mapping it is a compile error.
 */
export type DomainErrorCode =
  | "VALIDATION_FAILED"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "IDEMPOTENCY_KEY_REUSED"
  | "IDEMPOTENCY_KEY_TOMBSTONED"
  | "CONCURRENT_REQUEST"
  | "CURRENCY_MISMATCH"
  | "AMOUNT_OVERFLOW"
  | "EXPENSE_NOT_FOUND";

/**
 * Base class for errors that express a violated business rule. Services throw
 * these; the HTTP boundary is responsible for mapping `code` to a status. Domain
 * errors deliberately carry no HTTP concepts.
 *
 * `message` is written for operators, not end users — the boundary substitutes a
 * generic client-facing message so internals are never revealed.
 */
export abstract class DomainError extends Error {
  abstract readonly code: DomainErrorCode;

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class ValidationError extends DomainError {
  readonly code = "VALIDATION_FAILED";

  /**
   * Paths of the fields that failed, e.g. `["amountMinor", "currency"]`. Paths
   * only — never the rejected values, so this stays safe to log and cannot echo
   * attacker-supplied content back to the client.
   */
  readonly fields: readonly string[];

  constructor(message: string, fields: readonly string[] = []) {
    super(message);
    this.fields = fields;
  }
}

/**
 * The caller could not be identified. Also raised when authentication succeeded
 * but produced a malformed `AuthContext`: an identity that cannot be parsed cannot
 * be authorized, so it is refused rather than treated as a bad request.
 */
export class UnauthenticatedError extends DomainError {
  readonly code = "UNAUTHENTICATED";
}

export class ForbiddenError extends DomainError {
  readonly code = "FORBIDDEN";
}

/**
 * Thrown when an idempotency key is replayed with a payload that differs from the
 * request it was first used for. Replaying the stored response would be wrong (it
 * does not describe what the caller just asked for), and treating it as a new
 * request would break the idempotency guarantee — so both are refused.
 */
export class IdempotencyKeyReusedError extends DomainError {
  readonly code = "IDEMPOTENCY_KEY_REUSED";
}

/**
 * Thrown when an idempotency key resolves to a tombstoned entry.
 *
 * Neither alternative is acceptable: replaying the stored row would tell the caller
 * their transaction is live when reads will never return it, and inserting a fresh
 * row would resurrect data an erasure deliberately removed.
 */
export class IdempotencyKeyTombstonedError extends DomainError {
  readonly code = "IDEMPOTENCY_KEY_TOMBSTONED";
}

/**
 * Two requests for the same (user, idempotency key) reached the database at once.
 * Safe to retry — the retry will observe the committed winner and replay it.
 */
export class ConcurrentRequestError extends DomainError {
  readonly code = "CONCURRENT_REQUEST";
}

/** Arithmetic was attempted across two different currencies. */
export class CurrencyMismatchError extends DomainError {
  readonly code = "CURRENCY_MISMATCH";
}

/** A monetary total left the range this service can represent exactly. */
export class AmountOverflowError extends DomainError {
  readonly code = "AMOUNT_OVERFLOW";
}

/**
 * No active expense matches the requested id for the requested user. Covers
 * both a missing row and one that belongs to someone else or is tombstoned —
 * the caller cannot distinguish those cases from a genuinely absent id, so
 * treating them identically avoids confirming another user's expense exists.
 */
export class ExpenseNotFoundError extends DomainError {
  readonly code = "EXPENSE_NOT_FOUND";
}
