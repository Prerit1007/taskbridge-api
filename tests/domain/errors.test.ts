import { describe, expect, it } from "vitest";
import {
  DomainError,
  ForbiddenError,
  IdempotencyKeyReusedError,
  ValidationError,
} from "../../src/domain/errors";

describe("domain errors", () => {
  it.each([
    { error: new ValidationError("bad input"), code: "VALIDATION_FAILED", name: "ValidationError" },
    { error: new ForbiddenError("not entitled"), code: "FORBIDDEN", name: "ForbiddenError" },
    {
      error: new IdempotencyKeyReusedError("key reused"),
      code: "IDEMPOTENCY_KEY_REUSED",
      name: "IdempotencyKeyReusedError",
    },
  ])("exposes a stable code and its own name for $name", ({ error, code, name }) => {
    expect(error).toBeInstanceOf(DomainError);
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(code);
    expect(error.name).toBe(name);
    expect(error.stack).toBeTypeOf("string");
  });
});

describe("ValidationError", () => {
  it("defaults to no field paths", () => {
    expect(new ValidationError("bad input").fields).toEqual([]);
  });

  it("carries the supplied field paths", () => {
    expect(new ValidationError("bad input", ["amountMinor", "currency"]).fields).toEqual([
      "amountMinor",
      "currency",
    ]);
  });
});
