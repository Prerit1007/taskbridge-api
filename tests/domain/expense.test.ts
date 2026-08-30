import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/domain/errors";
import {
  FINGERPRINTED_EXPENSE_COMMAND_FIELDS,
  MAX_AMOUNT_MINOR,
  MAX_DESCRIPTION_LENGTH,
  MAX_PARTICIPANTS,
  MAX_RAW_DESCRIPTION_LENGTH,
  balanceForUser,
  buildExpense,
  createExpenseCommandSchema,
  isSameExpenseRequest,
  isTombstoned,
  moneyOf,
  netBalances,
  parseCreateExpenseCommand,
  parseExpenseIdempotencyKey,
  splitEqually,
  type CreateExpenseCommand,
  type Expense,
} from "../../src/domain/expense";
import { ID_POOL, TRANSACTION_ID_1, USER_A, USER_B } from "../support/fakes";

const USER_C = ID_POOL[0] as string;
const USER_D = ID_POOL[1] as string;

const validPayload = {
  payerId: USER_A,
  amountMinor: 10_000,
  currency: "GBP",
  description: "Dinner at Dishoom",
  participantIds: [USER_A, USER_B],
} as const;

function command(): CreateExpenseCommand {
  return parseCreateExpenseCommand(validPayload);
}

function expense(overrides: Partial<Expense> = {}): Expense {
  return {
    ...buildExpense({
      id: TRANSACTION_ID_1,
      command: command(),
      idempotencyKey: "key-00000001",
      createdAt: "2026-08-28T10:00:00.000Z",
    }),
    ...overrides,
  };
}

describe("parseCreateExpenseCommand", () => {
  it("accepts a well-formed payload", () => {
    expect(parseCreateExpenseCommand(validPayload)).toEqual({
      payerId: USER_A,
      amountMinor: 10_000,
      currency: "GBP",
      description: "Dinner at Dishoom",
      participantIds: [USER_A, USER_B],
    });
  });

  it("defaults an absent description to null rather than undefined", () => {
    const { description, ...withoutDescription } = validPayload;
    expect(description).toBeTypeOf("string");
    expect(parseCreateExpenseCommand(withoutDescription).description).toBeNull();
  });

  it("normalises currency case and surrounding whitespace", () => {
    expect(parseCreateExpenseCommand({ ...validPayload, currency: " usd " }).currency).toBe("USD");
  });

  it("rejects a currency outside the supported set", () => {
    expect(() => parseCreateExpenseCommand({ ...validPayload, currency: "ABC" })).toThrowError(
      ValidationError,
    );
  });

  it("rejects an unknown field instead of silently dropping it", () => {
    expect(() => parseCreateExpenseCommand({ ...validPayload, isSettled: true })).toThrowError(
      ValidationError,
    );
  });

  it("rejects a zero amount", () => {
    expect(() => parseCreateExpenseCommand({ ...validPayload, amountMinor: 0 })).toThrowError(
      ValidationError,
    );
  });

  it("rejects a negative amount", () => {
    expect(() => parseCreateExpenseCommand({ ...validPayload, amountMinor: -1 })).toThrowError(
      ValidationError,
    );
  });

  it("accepts the maximum representable amount", () => {
    expect(
      parseCreateExpenseCommand({ ...validPayload, amountMinor: MAX_AMOUNT_MINOR }).amountMinor,
    ).toBe(MAX_AMOUNT_MINOR);
  });

  it("rejects an amount above the maximum representable amount", () => {
    expect(() =>
      parseCreateExpenseCommand({ ...validPayload, amountMinor: MAX_AMOUNT_MINOR + 2 }),
    ).toThrowError(ValidationError);
  });

  it.each([0.5, 1.01, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects the non-integer amount %s",
    (amountMinor) => {
      expect(() => parseCreateExpenseCommand({ ...validPayload, amountMinor })).toThrowError(
        ValidationError,
      );
    },
  );

  it("rejects a description over the raw input cap", () => {
    expect(() =>
      parseCreateExpenseCommand({
        ...validPayload,
        description: "x".repeat(MAX_RAW_DESCRIPTION_LENGTH + 1),
      }),
    ).toThrowError(ValidationError);
  });

  it("rejects a description whose trimmed length exceeds the limit", () => {
    expect(() =>
      parseCreateExpenseCommand({
        ...validPayload,
        description: "x".repeat(MAX_DESCRIPTION_LENGTH + 1),
      }),
    ).toThrowError(ValidationError);
  });

  it.each(["user-1", "", "0190a1b2-c3d4-7e00-8f00", 42, null])(
    "rejects the non-uuid payerId %o",
    (payerId) => {
      expect(() => parseCreateExpenseCommand({ ...validPayload, payerId })).toThrowError(
        ValidationError,
      );
    },
  );

  it("rejects fewer than two participants", () => {
    expect(() =>
      parseCreateExpenseCommand({ ...validPayload, participantIds: [USER_A] }),
    ).toThrowError(ValidationError);
  });

  it("rejects more participants than the cap allows", () => {
    const tooMany = Array.from({ length: MAX_PARTICIPANTS + 1 }, () => USER_A);
    expect(() =>
      parseCreateExpenseCommand({ ...validPayload, participantIds: tooMany }),
    ).toThrowError(ValidationError);
  });

  it("rejects duplicate participant ids", () => {
    expect(() =>
      parseCreateExpenseCommand({ ...validPayload, participantIds: [USER_A, USER_A] }),
    ).toThrowError(ValidationError);
  });

  it("rejects a non-uuid participant id", () => {
    expect(() =>
      parseCreateExpenseCommand({ ...validPayload, participantIds: [USER_A, "not-a-uuid"] }),
    ).toThrowError(ValidationError);
  });

  it.each([null, undefined, "a string", 42, []])("rejects the payload %o", (payload) => {
    expect(() => parseCreateExpenseCommand(payload)).toThrowError(ValidationError);
  });
});

describe("parseExpenseIdempotencyKey", () => {
  it("accepts a well-formed key", () => {
    expect(parseExpenseIdempotencyKey("split-2026-08-28-0001")).toBe("split-2026-08-28-0001");
  });

  it.each([undefined, null, "", "short", "has spaces", "has/slash", "x".repeat(256)])(
    "rejects the key %o",
    (key) => {
      expect(() => parseExpenseIdempotencyKey(key)).toThrowError(ValidationError);
    },
  );
});

describe("splitEqually", () => {
  it("divides evenly when the amount divides cleanly", () => {
    expect(splitEqually({ amountMinor: 10_000, currency: "GBP" }, [USER_A, USER_B])).toEqual([
      { userId: USER_A, shareMinor: 5_000 },
      { userId: USER_B, shareMinor: 5_000 },
    ]);
  });

  it("distributes the remainder to the first participants, and shares still sum exactly", () => {
    const shares = splitEqually({ amountMinor: 10, currency: "GBP" }, [USER_A, USER_B, USER_C]);

    expect(shares).toEqual([
      { userId: USER_A, shareMinor: 4 },
      { userId: USER_B, shareMinor: 3 },
      { userId: USER_C, shareMinor: 3 },
    ]);
    expect(shares.reduce((total, share) => total + share.shareMinor, 0)).toBe(10);
  });

  it("never loses a minor unit across a wide range of splits", () => {
    for (let amountMinor = 1; amountMinor <= 20; amountMinor += 1) {
      for (let count = 2; count <= 6; count += 1) {
        const ids = Array.from({ length: count }, (_unused, index) => `participant-${index}`);
        const shares = splitEqually({ amountMinor, currency: "GBP" }, ids);
        expect(shares.reduce((total, share) => total + share.shareMinor, 0)).toBe(amountMinor);
      }
    }
  });
});

describe("buildExpense", () => {
  it("stamps server-controlled fields, splits equally, and leaves the entry untombstoned", () => {
    expect(
      buildExpense({
        id: TRANSACTION_ID_1,
        command: command(),
        idempotencyKey: "key-00000001",
        createdAt: "2026-08-28T10:00:00.000Z",
      }),
    ).toEqual({
      id: TRANSACTION_ID_1,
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
    });
  });
});

describe("isSameExpenseRequest", () => {
  it("fingerprints every caller-supplied field of the command", () => {
    expect([...FINGERPRINTED_EXPENSE_COMMAND_FIELDS].sort()).toEqual(
      Object.keys(createExpenseCommandSchema.shape).sort(),
    );
  });

  it("matches an identical request", () => {
    expect(isSameExpenseRequest(expense(), command())).toBe(true);
  });

  it("matches when participant order differs but the set is the same", () => {
    const reordered = { ...command(), participantIds: [USER_B, USER_A] };
    expect(isSameExpenseRequest(expense(), reordered)).toBe(true);
  });

  const divergences: ReadonlyArray<{
    readonly field: string;
    readonly override: Partial<CreateExpenseCommand>;
  }> = [
    { field: "payerId", override: { payerId: USER_B } },
    { field: "amountMinor", override: { amountMinor: 10_001 } },
    { field: "currency", override: { currency: "EUR" } },
    { field: "description", override: { description: "Dinner at Dishoom, round two" } },
    { field: "participantIds", override: { participantIds: [USER_A, USER_C] } },
  ];

  it.each(divergences)("does not match when $field differs", ({ override }) => {
    expect(isSameExpenseRequest(expense(), { ...command(), ...override })).toBe(false);
  });
});

describe("moneyOf", () => {
  it("pairs the total amount with its currency", () => {
    expect(moneyOf(expense())).toEqual({ amountMinor: 10_000, currency: "GBP" });
  });
});

describe("balanceForUser", () => {
  it("credits the payer with what they paid minus their own share", () => {
    expect(balanceForUser(expense(), USER_A)).toEqual({ amountMinor: 5_000, currency: "GBP" });
  });

  it("debits a non-payer participant their full share", () => {
    expect(balanceForUser(expense(), USER_B)).toEqual({ amountMinor: -5_000, currency: "GBP" });
  });

  it("is zero for someone with no stake in the expense", () => {
    expect(balanceForUser(expense(), USER_D)).toEqual({ amountMinor: 0, currency: "GBP" });
  });

  it("credits the full amount when the payer is not among the participants", () => {
    const command = parseCreateExpenseCommand({
      ...validPayload,
      payerId: USER_C,
      participantIds: [USER_A, USER_B],
    });
    const paidByOutsider = buildExpense({
      id: TRANSACTION_ID_1,
      command,
      idempotencyKey: "key-00000002",
      createdAt: "2026-08-28T10:00:00.000Z",
    });

    expect(balanceForUser(paidByOutsider, USER_C)).toEqual({
      amountMinor: 10_000,
      currency: "GBP",
    });
  });
});

describe("netBalances", () => {
  it("nets every party to exactly zero in total", () => {
    const balances = netBalances(expense());
    expect(balances.reduce((total, balance) => total + balance.balanceMinor, 0)).toBe(0);
  });

  it("collapses the payer and a participant into one entry when they are the same person", () => {
    const balances = netBalances(expense());
    const payerEntries = balances.filter((balance) => balance.userId === USER_A);
    expect(payerEntries).toEqual([{ userId: USER_A, balanceMinor: 5_000 }]);
  });
});

describe("isTombstoned", () => {
  it("is false for an active entry", () => {
    expect(isTombstoned(expense())).toBe(false);
  });

  it("is true once a tombstone is set", () => {
    expect(isTombstoned(expense({ deletedAt: "2026-08-28T11:00:00.000Z" }))).toBe(true);
  });
});
