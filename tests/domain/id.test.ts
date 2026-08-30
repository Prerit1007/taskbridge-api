import { describe, expect, it } from "vitest";
import { fixedClock } from "../../src/domain/clock";
import { createUuidV7Generator, sequenceIdGenerator, uuidV7 } from "../../src/domain/id";
import { TRANSACTION_ID_1, TRANSACTION_ID_2 } from "../support/fakes";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("uuidV7", () => {
  it("emits a version 7, RFC 9562 variant identifier", () => {
    expect(uuidV7(Date.parse("2026-08-28T10:00:00.000Z"))).toMatch(UUID_PATTERN);
  });

  it("encodes the timestamp in the leading 48 bits", () => {
    const epochMilliseconds = Date.parse("2026-08-28T10:00:00.000Z");
    const id = uuidV7(epochMilliseconds);
    const encoded = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
    expect(encoded).toBe(epochMilliseconds);
  });

  it("sorts chronologically as a string", () => {
    const earlier = uuidV7(Date.parse("2026-08-28T10:00:00.000Z"));
    const later = uuidV7(Date.parse("2026-08-28T10:00:00.001Z"));
    expect(earlier < later).toBe(true);
  });

  it("is unique across calls within the same millisecond", () => {
    const epochMilliseconds = Date.parse("2026-08-28T10:00:00.000Z");
    const ids = new Set(Array.from({ length: 1_000 }, () => uuidV7(epochMilliseconds)));
    expect(ids.size).toBe(1_000);
  });

  it("handles the zero timestamp", () => {
    expect(uuidV7(0)).toMatch(UUID_PATTERN);
    expect(uuidV7(0).startsWith("00000000-0000-7")).toBe(true);
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2])(
    "rejects the timestamp %s",
    (epochMilliseconds) => {
      expect(() => uuidV7(epochMilliseconds)).toThrowError(RangeError);
    },
  );
});

describe("createUuidV7Generator", () => {
  it("reads the injected clock rather than the wall clock", () => {
    const instant = new Date("2026-08-28T10:00:00.000Z");
    const id = createUuidV7Generator(fixedClock(instant)).next();
    const encoded = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
    expect(encoded).toBe(instant.getTime());
  });
});

describe("sequenceIdGenerator", () => {
  it("returns the configured identifiers in order", () => {
    const ids = sequenceIdGenerator([TRANSACTION_ID_1, TRANSACTION_ID_2]);
    expect(ids.next()).toBe(TRANSACTION_ID_1);
    expect(ids.next()).toBe(TRANSACTION_ID_2);
  });

  it("throws once exhausted, so an unexpected extra insert cannot pass silently", () => {
    const ids = sequenceIdGenerator([TRANSACTION_ID_1]);
    expect(ids.next()).toBe(TRANSACTION_ID_1);
    expect(() => ids.next()).toThrowError(/exhausted/);
  });
});
