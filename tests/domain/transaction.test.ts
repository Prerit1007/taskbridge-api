import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/domain/errors";
import {
  FINGERPRINTED_COMMAND_FIELDS,
  MAX_AMOUNT_MINOR,
  MAX_DESCRIPTION_LENGTH,
  MAX_PAGE_OFFSET,
  MAX_PAGE_SIZE,
  MAX_RAW_DESCRIPTION_LENGTH,
  buildTransaction,
  createTransactionCommandSchema,
  isSameTransactionRequest,
  isTombstoned,
  moneyOf,
  parseCreateTransactionCommand,
  parseIdempotencyKey,
  parseListTransactionsOptions,
  signedMoneyOf,
  type CreateTransactionCommand,
  type Transaction,
} from "../../src/domain/transaction";
import { TRANSACTION_ID_1, USER_A } from "../support/fakes";

const validPayload = {
  userId: USER_A,
  amountMinor: 12_345,
  currency: "GBP",
  direction: "debit",
  description: "Invoice 4417",
} as const;

function command(): CreateTransactionCommand {
  return parseCreateTransactionCommand(validPayload);
}

function transaction(overrides: Partial<Transaction> = {}): Transaction {
  return {
    ...buildTransaction({
      id: TRANSACTION_ID_1,
      command: command(),
      idempotencyKey: "key-00000001",
      createdAt: "2026-08-28T10:00:00.000Z",
    }),
    ...overrides,
  };
}

describe("parseCreateTransactionCommand", () => {
  it("accepts a well-formed payload", () => {
    expect(parseCreateTransactionCommand(validPayload)).toEqual({
      userId: USER_A,
      amountMinor: 12_345,
      currency: "GBP",
      direction: "debit",
      description: "Invoice 4417",
    });
  });

  it("defaults an absent description to null rather than undefined", () => {
    const { description, ...withoutDescription } = validPayload;
    expect(description).toBeTypeOf("string");
    expect(parseCreateTransactionCommand(withoutDescription).description).toBeNull();
  });

  it("accepts an explicit null description", () => {
    expect(
      parseCreateTransactionCommand({ ...validPayload, description: null }).description,
    ).toBeNull();
  });

  it("normalises currency case and surrounding whitespace", () => {
    expect(parseCreateTransactionCommand({ ...validPayload, currency: " usd " }).currency).toBe(
      "USD",
    );
  });

  it("rejects a currency outside the supported set", () => {
    expect(() => parseCreateTransactionCommand({ ...validPayload, currency: "ABC" })).toThrowError(
      ValidationError,
    );
  });

  it("trims a description", () => {
    expect(
      parseCreateTransactionCommand({ ...validPayload, description: "  spaced  " }).description,
    ).toBe("spaced");
  });

  it("bounds the description after trimming, not before", () => {
    // 500 significant characters wrapped in whitespace trims to exactly the limit.
    const padded = `   ${"x".repeat(MAX_DESCRIPTION_LENGTH)}   `;
    expect(parseCreateTransactionCommand({ ...validPayload, description: padded }).description)
      .toHaveLength(MAX_DESCRIPTION_LENGTH);
  });

  it("rejects an unknown field instead of silently dropping it", () => {
    expect(() => parseCreateTransactionCommand({ ...validPayload, isSettled: true })).toThrowError(
      ValidationError,
    );
  });

  it("rejects a zero amount", () => {
    expect(() => parseCreateTransactionCommand({ ...validPayload, amountMinor: 0 })).toThrowError(
      ValidationError,
    );
  });

  it("rejects a negative amount", () => {
    expect(() => parseCreateTransactionCommand({ ...validPayload, amountMinor: -1 })).toThrowError(
      ValidationError,
    );
  });

  it("accepts the maximum representable amount", () => {
    expect(
      parseCreateTransactionCommand({ ...validPayload, amountMinor: MAX_AMOUNT_MINOR })
        .amountMinor,
    ).toBe(MAX_AMOUNT_MINOR);
  });

  it("rejects an amount above the maximum representable amount", () => {
    expect(() =>
      parseCreateTransactionCommand({ ...validPayload, amountMinor: MAX_AMOUNT_MINOR + 2 }),
    ).toThrowError(ValidationError);
  });

  it.each([0.5, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects the non-integer amount %s",
    (amountMinor) => {
      expect(() => parseCreateTransactionCommand({ ...validPayload, amountMinor })).toThrowError(
        ValidationError,
      );
    },
  );

  it("rejects a missing currency, since there is no default", () => {
    const { currency, ...withoutCurrency } = validPayload;
    expect(currency).toBe("GBP");
    expect(() => parseCreateTransactionCommand(withoutCurrency)).toThrowError(ValidationError);
  });

  it("rejects an unknown direction", () => {
    expect(() =>
      parseCreateTransactionCommand({ ...validPayload, direction: "reversal" }),
    ).toThrowError(ValidationError);
  });

  it.each(["user-1", "", "0190a1b2-c3d4-7e00-8f00", 42, null])(
    "rejects the non-uuid userId %o",
    (userId) => {
      expect(() => parseCreateTransactionCommand({ ...validPayload, userId })).toThrowError(
        ValidationError,
      );
    },
  );

  it("rejects a description over the raw input cap", () => {
    expect(() =>
      parseCreateTransactionCommand({
        ...validPayload,
        description: "x".repeat(MAX_RAW_DESCRIPTION_LENGTH + 1),
      }),
    ).toThrowError(ValidationError);
  });

  it("rejects a description whose trimmed length exceeds the limit", () => {
    expect(() =>
      parseCreateTransactionCommand({
        ...validPayload,
        description: "x".repeat(MAX_DESCRIPTION_LENGTH + 1),
      }),
    ).toThrowError(ValidationError);
  });

  it("rejects a whitespace-only description", () => {
    expect(() =>
      parseCreateTransactionCommand({ ...validPayload, description: "   " }),
    ).toThrowError(ValidationError);
  });

  it.each([null, undefined, "a string", 42, []])("rejects the payload %o", (payload) => {
    expect(() => parseCreateTransactionCommand(payload)).toThrowError(ValidationError);
  });

  it("reports failing field paths without echoing the rejected value", () => {
    try {
      parseCreateTransactionCommand({ ...validPayload, amountMinor: -7, currency: "nope" });
      expect.unreachable("expected a ValidationError");
    } catch (error: unknown) {
      if (!(error instanceof ValidationError)) {
        throw error;
      }
      expect([...error.fields].sort()).toEqual(["amountMinor", "currency"]);
      expect(JSON.stringify(error.fields)).not.toContain("nope");
      expect(error.message).not.toContain("nope");
    }
  });
});

describe("parseIdempotencyKey", () => {
  it("accepts a well-formed key", () => {
    expect(parseIdempotencyKey("order-2026-08-28-0001")).toBe("order-2026-08-28-0001");
  });

  it.each([undefined, null, "", "short", "has spaces", "has/slash", "x".repeat(256)])(
    "rejects the key %o",
    (key) => {
      expect(() => parseIdempotencyKey(key)).toThrowError(ValidationError);
    },
  );
});

describe("parseListTransactionsOptions", () => {
  it("applies defaults when nothing is supplied", () => {
    expect(parseListTransactionsOptions(undefined)).toEqual({ limit: 50, offset: 0 });
  });

  it("accepts the string form a query string actually produces", () => {
    // `?limit=10&offset=20` arrives as strings; a bare z.number() would 400 here.
    expect(parseListTransactionsOptions({ limit: "10", offset: "20" })).toEqual({
      limit: 10,
      offset: 20,
    });
  });

  it("accepts numbers too, for non-HTTP callers", () => {
    expect(parseListTransactionsOptions({ limit: 10, offset: 20 })).toEqual({
      limit: 10,
      offset: 20,
    });
  });

  it("accepts the boundary values", () => {
    expect(parseListTransactionsOptions({ limit: MAX_PAGE_SIZE, offset: MAX_PAGE_OFFSET })).toEqual(
      { limit: MAX_PAGE_SIZE, offset: MAX_PAGE_OFFSET },
    );
  });

  it.each([
    { limit: "abc" },
    { limit: "" },
    { limit: MAX_PAGE_SIZE + 1 },
    { limit: "0" },
    { offset: "-1" },
    { offset: MAX_PAGE_OFFSET + 1 },
    { limit: "10.5" },
    { page: 2 },
    { limit: ["1", "2"] },
  ])("rejects the options %o", (options) => {
    expect(() => parseListTransactionsOptions(options)).toThrowError(ValidationError);
  });
});

describe("buildTransaction", () => {
  it("stamps server-controlled fields and leaves the entry untombstoned", () => {
    expect(
      buildTransaction({
        id: TRANSACTION_ID_1,
        command: command(),
        idempotencyKey: "key-00000001",
        createdAt: "2026-08-28T10:00:00.000Z",
      }),
    ).toEqual({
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
    });
  });
});

describe("isSameTransactionRequest", () => {
  it("fingerprints every caller-supplied field of the command", () => {
    // Guards the failure mode a hand-written `&&` chain had: adding a command field
    // without extending the comparison would silently replay the wrong response.
    expect([...FINGERPRINTED_COMMAND_FIELDS].sort()).toEqual(
      Object.keys(createTransactionCommandSchema.shape).sort(),
    );
  });

  it("matches an identical request", () => {
    expect(isSameTransactionRequest(transaction(), command())).toBe(true);
  });

  const divergences: ReadonlyArray<{
    readonly field: string;
    readonly override: Partial<CreateTransactionCommand>;
  }> = [
    { field: "userId", override: { userId: "0190a1b2-c3d4-7e00-8f00-000000000009" } },
    { field: "amountMinor", override: { amountMinor: 12_346 } },
    { field: "currency", override: { currency: "EUR" } },
    { field: "direction", override: { direction: "credit" } },
    { field: "description", override: { description: "Invoice 4418" } },
  ];

  it.each(divergences)("does not match when $field differs", ({ override }) => {
    expect(isSameTransactionRequest(transaction(), { ...command(), ...override })).toBe(false);
  });
});

describe("moneyOf / signedMoneyOf", () => {
  it("pairs the amount with its currency", () => {
    expect(moneyOf(transaction())).toEqual({ amountMinor: 12_345, currency: "GBP" });
  });

  it("negates a debit and keeps the currency attached", () => {
    expect(signedMoneyOf(transaction())).toEqual({ amountMinor: -12_345, currency: "GBP" });
  });

  it("leaves a credit positive", () => {
    expect(signedMoneyOf(transaction({ direction: "credit" }))).toEqual({
      amountMinor: 12_345,
      currency: "GBP",
    });
  });
});

describe("isTombstoned", () => {
  it("is false for an active entry", () => {
    expect(isTombstoned(transaction())).toBe(false);
  });

  it("is true once a tombstone is set", () => {
    expect(isTombstoned(transaction({ deletedAt: "2026-08-28T11:00:00.000Z" }))).toBe(true);
  });
});
