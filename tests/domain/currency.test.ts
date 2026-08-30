import { describe, expect, it } from "vitest";
import {
  CURRENCY_CODES,
  currencySchema,
  exponentFor,
  formatMoney,
  money,
  negateMoney,
  sumMoney,
} from "../../src/domain/currency";
import { AmountOverflowError, CurrencyMismatchError } from "../../src/domain/errors";

describe("currencySchema", () => {
  it.each([...CURRENCY_CODES])("accepts the supported code %s", (code) => {
    expect(currencySchema.parse(code)).toBe(code);
  });

  it("normalises case and surrounding whitespace", () => {
    expect(currencySchema.parse("  gbp  ")).toBe("GBP");
  });

  it("treats a padded value the same as an unpadded one", () => {
    expect(currencySchema.parse("         usd         ")).toBe("USD");
  });

  it.each(["ABC", "ZZZ", "QQQ"])("rejects the well-formed but fictional code %s", (code) => {
    expect(currencySchema.safeParse(code).success).toBe(false);
  });

  it("rejects XXX, which is ISO-4217's code for no currency", () => {
    expect(currencySchema.safeParse("XXX").success).toBe(false);
  });

  it("rejects XTS, reserved for testing", () => {
    expect(currencySchema.safeParse("XTS").success).toBe(false);
  });

  it.each(["XAU", "XAG"])("rejects the commodity code %s, which has no minor unit", (code) => {
    expect(currencySchema.safeParse(code).success).toBe(false);
  });

  it("rejects BTC, which is not an ISO-4217 currency", () => {
    expect(currencySchema.safeParse("BTC").success).toBe(false);
  });

  it.each(["", "US", "USDD", "12", "$$$", "us1"])("rejects the malformed code %o", (code) => {
    expect(currencySchema.safeParse(code).success).toBe(false);
  });

  it("rejects a value whose uppercase form only looks ASCII", () => {
    // "usı".toUpperCase() is "USI" -- three ASCII uppercase letters that a
    // /^[A-Z]{3}$/ check would have admitted. The allowlist rejects it.
    expect("usı".toUpperCase()).toBe("USI");
    expect(currencySchema.safeParse("usı").success).toBe(false);
  });

  it.each([null, undefined, 42, {}, []])("rejects the non-string input %o", (input) => {
    expect(currencySchema.safeParse(input).success).toBe(false);
  });
});

describe("exponentFor", () => {
  it("is 2 for the common decimal currencies", () => {
    expect(exponentFor("GBP")).toBe(2);
    expect(exponentFor("USD")).toBe(2);
    expect(exponentFor("EUR")).toBe(2);
  });

  it("is 0 for JPY, which has no minor unit", () => {
    expect(exponentFor("JPY")).toBe(0);
  });

  it("is 3 for KWD, which divides into thousandths", () => {
    expect(exponentFor("KWD")).toBe(3);
  });

  it("defines an exponent for every supported code", () => {
    for (const code of CURRENCY_CODES) {
      expect(Number.isInteger(exponentFor(code))).toBe(true);
    }
  });
});

describe("formatMoney", () => {
  it("scales by the currency's own exponent, not by 100", () => {
    // The same integer, three different values. This is the whole point of the
    // exponent table: dividing by 100 would be wrong for two of these three.
    expect(formatMoney(money(1000, "USD"))).toBe("10.00 USD");
    expect(formatMoney(money(1000, "JPY"))).toBe("1000 JPY");
    expect(formatMoney(money(1000, "KWD"))).toBe("1.000 KWD");
  });

  it("pads the fractional part", () => {
    expect(formatMoney(money(5, "GBP"))).toBe("0.05 GBP");
    expect(formatMoney(money(5, "KWD"))).toBe("0.005 KWD");
  });

  it("keeps the sign on a value below one major unit", () => {
    expect(formatMoney(money(-50, "GBP"))).toBe("-0.50 GBP");
  });

  it("formats a negative zero-exponent amount", () => {
    expect(formatMoney(money(-1000, "JPY"))).toBe("-1000 JPY");
  });

  it("formats zero", () => {
    expect(formatMoney(money(0, "GBP"))).toBe("0.00 GBP");
    expect(formatMoney(money(0, "JPY"))).toBe("0 JPY");
  });

  it("formats the largest representable amount without exponent notation", () => {
    expect(formatMoney(money(Number.MAX_SAFE_INTEGER, "GBP"))).toBe("90071992547409.91 GBP");
  });
});

describe("negateMoney", () => {
  it("flips the sign and keeps the currency", () => {
    expect(negateMoney(money(500, "EUR"))).toEqual({ amountMinor: -500, currency: "EUR" });
  });
});

describe("sumMoney", () => {
  it("adds amounts sharing a currency", () => {
    expect(sumMoney([money(100, "GBP"), money(250, "GBP"), money(-50, "GBP")])).toEqual({
      amountMinor: 300,
      currency: "GBP",
    });
  });

  it("returns a single entry unchanged", () => {
    expect(sumMoney([money(7, "JPY")])).toEqual({ amountMinor: 7, currency: "JPY" });
  });

  it("refuses to combine different currencies rather than returning a wrong number", () => {
    expect(() => sumMoney([money(100, "GBP"), money(100, "USD")])).toThrowError(
      CurrencyMismatchError,
    );
  });

  it("refuses a mismatch that appears late in the set", () => {
    expect(() =>
      sumMoney([money(1, "GBP"), money(1, "GBP"), money(1, "GBP"), money(1, "JPY")]),
    ).toThrowError(CurrencyMismatchError);
  });

  it("refuses an empty set, which has no currency", () => {
    expect(() => sumMoney([])).toThrowError(CurrencyMismatchError);
  });

  it("refuses a total that leaves the exactly representable range", () => {
    expect(() =>
      sumMoney([money(Number.MAX_SAFE_INTEGER, "GBP"), money(Number.MAX_SAFE_INTEGER, "GBP")]),
    ).toThrowError(AmountOverflowError);
  });

  it("permits a total at exactly the representable maximum", () => {
    expect(
      sumMoney([money(Number.MAX_SAFE_INTEGER - 1, "GBP"), money(1, "GBP")]).amountMinor,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });
});
