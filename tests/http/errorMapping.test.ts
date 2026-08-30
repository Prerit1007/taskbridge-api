import { describe, expect, it } from "vitest";
import {
  AmountOverflowError,
  ConcurrentRequestError,
  CurrencyMismatchError,
  ForbiddenError,
  IdempotencyKeyReusedError,
  IdempotencyKeyTombstonedError,
  UnauthenticatedError,
  ValidationError,
  type DomainError,
} from "../../src/domain/errors";
import { notFoundResponse, toErrorResponse } from "../../src/http/errorMapping";
import {
  AppendOnlyViolationError,
  RepositoryIntegrityError,
  TransientDatabaseError,
} from "../../src/repositories/errors";
import { bodyParserError, postgresError } from "../support/fakes";

const CORRELATION_ID = "corr-1";

const domainCases: ReadonlyArray<{
  readonly error: DomainError;
  readonly status: number;
  readonly code: string;
}> = [
  { error: new ValidationError("bad"), status: 400, code: "VALIDATION_FAILED" },
  { error: new UnauthenticatedError("no creds"), status: 401, code: "UNAUTHENTICATED" },
  { error: new ForbiddenError("nope"), status: 403, code: "FORBIDDEN" },
  { error: new IdempotencyKeyReusedError("reused"), status: 409, code: "IDEMPOTENCY_KEY_REUSED" },
  {
    error: new IdempotencyKeyTombstonedError("deleted"),
    status: 409,
    code: "IDEMPOTENCY_KEY_TOMBSTONED",
  },
  { error: new ConcurrentRequestError("racing"), status: 409, code: "CONCURRENT_REQUEST" },
  { error: new CurrencyMismatchError("mixed"), status: 422, code: "CURRENCY_MISMATCH" },
  { error: new AmountOverflowError("too big"), status: 422, code: "AMOUNT_OVERFLOW" },
];

describe("toErrorResponse", () => {
  it.each(domainCases)("maps $code to $status", ({ error, status, code }) => {
    const response = toErrorResponse(error, CORRELATION_ID);

    expect(response.status).toBe(status);
    expect(response.body.error.code).toBe(code);
    expect(response.body.error.correlationId).toBe(CORRELATION_ID);
    expect(response.body.error.message).toBeTypeOf("string");
    expect(response.body.error.message.length).toBeGreaterThan(0);
  });

  it("never returns the operator-facing message", () => {
    const response = toErrorResponse(
      new ForbiddenError("actor 0190a1b2 is not entitled to user 0190c3d4"),
      CORRELATION_ID,
    );
    expect(response.body.error.message).not.toContain("0190a1b2");
  });

  it("includes failing field paths for a validation error", () => {
    const response = toErrorResponse(
      new ValidationError("bad", ["amountMinor", "currency"]),
      CORRELATION_ID,
    );
    expect(response.body.error.fields).toEqual(["amountMinor", "currency"]);
  });

  it("omits fields for errors that are not validation failures", () => {
    expect(toErrorResponse(new ForbiddenError("nope"), CORRELATION_ID).body.error.fields).toBeUndefined();
  });

  it("maps a transient database failure to 503", () => {
    const response = toErrorResponse(new TransientDatabaseError("deadlock"), CORRELATION_ID);
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("maps an oversized body to 413", () => {
    const response = toErrorResponse(bodyParserError("entity.too.large"), CORRELATION_ID);
    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it.each(["entity.parse.failed", "entity.verify.failed", "entity.encoding.unsupported"])(
    "maps the body-parser failure %s to 400",
    (type) => {
      const response = toErrorResponse(bodyParserError(type), CORRELATION_ID);
      expect(response.status).toBe(400);
      expect(response.body.error.code).toBe("BAD_REQUEST");
    },
  );

  it.each([
    new RepositoryIntegrityError("row failed validation for column(s): amount_minor"),
    new AppendOnlyViolationError("trigger rejected the write"),
    new TypeError("undefined is not a function"),
    "a bare string",
    null,
  ])("collapses %o to a generic 500", (error) => {
    const response = toErrorResponse(error, CORRELATION_ID);
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe("INTERNAL_ERROR");
  });

  it("leaks no database internals from an untranslated driver error", () => {
    const failure = Object.assign(postgresError("23505", "duplicate key value"), {
      detail: "Key (user_id, idempotency_key)=(0190a1b2, key-1) already exists.",
      table: "transactions",
    });

    const serialized = JSON.stringify(toErrorResponse(failure, CORRELATION_ID));

    expect(serialized).not.toContain("Key (user_id");
    expect(serialized).not.toContain("transactions");
    expect(serialized).not.toContain("23505");
    expect(serialized).not.toContain("duplicate key");
  });

  it("leaks no stack trace", () => {
    const serialized = JSON.stringify(toErrorResponse(new Error("boom"), CORRELATION_ID));
    expect(serialized).not.toContain("boom");
    expect(serialized).not.toContain("at ");
  });
});

describe("notFoundResponse", () => {
  it("uses the same uniform body shape", () => {
    const response = notFoundResponse(CORRELATION_ID);
    expect(response.status).toBe(404);
    expect(response.body.error).toMatchObject({
      code: "NOT_FOUND",
      correlationId: CORRELATION_ID,
    });
  });
});
