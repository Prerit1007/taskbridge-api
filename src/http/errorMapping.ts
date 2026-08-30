import { DomainError, ValidationError, type DomainErrorCode } from "../domain/errors";
import { TransientDatabaseError } from "../repositories/errors";

/** Codes returned for failures that are not domain errors. */
export type TransportErrorCode = "BAD_REQUEST" | "PAYLOAD_TOO_LARGE" | "NOT_FOUND" | "SERVICE_UNAVAILABLE" | "INTERNAL_ERROR";

export type ErrorResponseCode = DomainErrorCode | TransportErrorCode;

/**
 * Uniform error body, per CLAUDE.md §2. `fields` appears only for validation
 * failures and carries field *paths* only — never the rejected values, so it cannot
 * echo attacker-supplied content back.
 */
export interface ErrorResponseBody {
  readonly error: {
    readonly code: ErrorResponseCode;
    readonly message: string;
    readonly correlationId: string;
    readonly fields?: readonly string[];
  };
}

export interface ErrorResponse {
  readonly status: number;
  readonly body: ErrorResponseBody;
}

/**
 * Exhaustive by construction: adding a `DomainErrorCode` without a status here is a
 * compile error, so a new error can never fall through to an accidental 500.
 */
const STATUS_BY_DOMAIN_CODE: Readonly<Record<DomainErrorCode, number>> = {
  VALIDATION_FAILED: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  IDEMPOTENCY_KEY_REUSED: 409,
  IDEMPOTENCY_KEY_TOMBSTONED: 409,
  CONCURRENT_REQUEST: 409,
  CURRENCY_MISMATCH: 422,
  AMOUNT_OVERFLOW: 422,
  EXPENSE_NOT_FOUND: 404,
};

/**
 * Client-facing messages. Deliberately static: a `DomainError.message` is written
 * for operators and may name internal state, so it is logged rather than returned.
 */
const MESSAGE_BY_DOMAIN_CODE: Readonly<Record<DomainErrorCode, string>> = {
  VALIDATION_FAILED: "The request was not valid.",
  UNAUTHENTICATED: "Authentication is required.",
  FORBIDDEN: "You are not permitted to act on this resource.",
  IDEMPOTENCY_KEY_REUSED: "This Idempotency-Key was already used for a different request.",
  IDEMPOTENCY_KEY_TOMBSTONED: "This Idempotency-Key belongs to a deleted resource.",
  CONCURRENT_REQUEST: "A competing request is in progress. Retry this request.",
  CURRENCY_MISMATCH: "Amounts in different currencies cannot be combined.",
  AMOUNT_OVERFLOW: "The resulting amount is too large to process.",
  EXPENSE_NOT_FOUND: "No matching expense was found.",
};

const MESSAGE_BY_TRANSPORT_CODE: Readonly<Record<TransportErrorCode, string>> = {
  BAD_REQUEST: "The request body could not be parsed.",
  PAYLOAD_TOO_LARGE: "The request body is too large.",
  NOT_FOUND: "Not found.",
  SERVICE_UNAVAILABLE: "The service is temporarily unavailable. Retry shortly.",
  INTERNAL_ERROR: "An internal error occurred.",
};

function propertyOf(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return undefined;
  }
  return Reflect.get(value, key);
}

function transportResponse(
  status: number,
  code: TransportErrorCode,
  correlationId: string,
): ErrorResponse {
  return {
    status,
    body: { error: { code, message: MESSAGE_BY_TRANSPORT_CODE[code], correlationId } },
  };
}

/**
 * Maps any thrown value to a status and a safe body.
 *
 * Nothing from the database or from a stack trace reaches the client: unrecognised
 * failures collapse to a generic 500 and are logged server-side instead.
 */
export function toErrorResponse(error: unknown, correlationId: string): ErrorResponse {
  if (error instanceof ValidationError) {
    return {
      status: STATUS_BY_DOMAIN_CODE.VALIDATION_FAILED,
      body: {
        error: {
          code: "VALIDATION_FAILED",
          message: MESSAGE_BY_DOMAIN_CODE.VALIDATION_FAILED,
          correlationId,
          fields: error.fields,
        },
      },
    };
  }

  if (error instanceof DomainError) {
    return {
      status: STATUS_BY_DOMAIN_CODE[error.code],
      body: {
        error: {
          code: error.code,
          message: MESSAGE_BY_DOMAIN_CODE[error.code],
          correlationId,
        },
      },
    };
  }

  if (error instanceof TransientDatabaseError) {
    return transportResponse(503, "SERVICE_UNAVAILABLE", correlationId);
  }

  // `express.json()` rejections arrive as errors tagged with a `type`. Without this
  // they would map to 500, when malformed JSON is plainly a client error.
  const bodyParserType = propertyOf(error, "type");
  if (bodyParserType === "entity.too.large") {
    return transportResponse(413, "PAYLOAD_TOO_LARGE", correlationId);
  }
  if (typeof bodyParserType === "string" && bodyParserType.startsWith("entity.")) {
    return transportResponse(400, "BAD_REQUEST", correlationId);
  }

  return transportResponse(500, "INTERNAL_ERROR", correlationId);
}

export function notFoundResponse(correlationId: string): ErrorResponse {
  return transportResponse(404, "NOT_FOUND", correlationId);
}
