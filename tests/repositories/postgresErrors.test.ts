import { describe, expect, it } from "vitest";
import {
  ConcurrentRequestError,
  ForbiddenError,
  ValidationError,
} from "../../src/domain/errors";
import {
  AppendOnlyViolationError,
  RepositoryIntegrityError,
  TransientDatabaseError,
} from "../../src/repositories/errors";
import { toRepositoryError } from "../../src/repositories/postgresErrors";
import { postgresError } from "../support/fakes";

describe("toRepositoryError", () => {
  it("maps a unique violation to a retryable conflict", () => {
    expect(toRepositoryError(postgresError("23505"))).toBeInstanceOf(ConcurrentRequestError);
  });

  it("maps a foreign key violation to an unsupported currency", () => {
    const translated = toRepositoryError(postgresError("23503"));
    expect(translated).toBeInstanceOf(ValidationError);
    if (!(translated instanceof ValidationError)) {
      throw new Error("expected a ValidationError");
    }
    expect(translated.fields).toEqual(["currency"]);
  });

  it.each(["22P02", "22003"])("maps the malformed-value code %s to a validation failure", (code) => {
    expect(toRepositoryError(postgresError(code))).toBeInstanceOf(ValidationError);
  });

  it("maps the append-only trigger's restrict violation to its own error", () => {
    expect(toRepositoryError(postgresError("2F003"))).toBeInstanceOf(AppendOnlyViolationError);
  });

  it.each(["57014", "40001", "40P01", "08006", "08003"])(
    "maps the transient code %s to a retryable failure",
    (code) => {
      expect(toRepositoryError(postgresError(code))).toBeInstanceOf(TransientDatabaseError);
    },
  );

  it.each(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EPIPE", "EAI_AGAIN"])(
    "maps the socket failure %s to a retryable failure",
    (code) => {
      expect(toRepositoryError(postgresError(code))).toBeInstanceOf(TransientDatabaseError);
    },
  );

  it.each(["23514", "23502"])("maps the constraint code %s to an integrity error", (code) => {
    expect(toRepositoryError(postgresError(code))).toBeInstanceOf(RepositoryIntegrityError);
  });

  it("maps an unrecognised sqlstate to an integrity error", () => {
    expect(toRepositoryError(postgresError("XX000"))).toBeInstanceOf(RepositoryIntegrityError);
  });

  it("preserves the sqlstate for operators but nothing else from the driver", () => {
    const failure = Object.assign(postgresError("23514", "violates check constraint"), {
      detail: "Failing row contains (0190a1b2, 500, GBP).",
      table: "transactions",
      constraint: "transactions_amount_minor_positive",
    });

    const translated = toRepositoryError(failure);
    if (!(translated instanceof Error)) {
      throw new Error("expected an Error");
    }
    expect(translated.message).toContain("23514");
    expect(translated.message).not.toContain("Failing row");
    expect(translated.message).not.toContain("GBP");
    expect(translated.message).not.toContain("transactions_amount_minor_positive");
  });

  it("passes a domain error through unchanged", () => {
    // DomainError also carries a string `code`; without an explicit guard a
    // ForbiddenError would be swallowed as a database integrity fault.
    const forbidden = new ForbiddenError("not entitled");
    expect(toRepositoryError(forbidden)).toBe(forbidden);
  });

  it("passes an already-translated repository error through unchanged", () => {
    const integrity = new RepositoryIntegrityError("already translated");
    expect(toRepositoryError(integrity)).toBe(integrity);
  });

  it.each([new TypeError("bug in mapping code"), new Error("plain"), "a string", null, undefined])(
    "passes the non-driver value %o through unchanged",
    (value) => {
      expect(toRepositoryError(value)).toBe(value);
    },
  );

  it("passes through an error whose code is not a string", () => {
    const failure = Object.assign(new Error("odd"), { code: 42 });
    expect(toRepositoryError(failure)).toBe(failure);
  });
});
