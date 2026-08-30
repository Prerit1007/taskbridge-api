import { describe, expect, it } from "vitest";
import { fixedClock, systemClock, toUtcIsoString } from "../../src/domain/clock";

describe("systemClock", () => {
  it("reads the wall clock", () => {
    const before = Date.now();
    const observed = systemClock.now().getTime();
    expect(observed).toBeGreaterThanOrEqual(before);
    expect(observed).toBeLessThanOrEqual(Date.now());
  });
});

describe("toUtcIsoString", () => {
  it("formats as UTC ISO-8601 with millisecond precision", () => {
    expect(toUtcIsoString(new Date(Date.UTC(2026, 7, 28, 10, 0, 0, 5)))).toBe(
      "2026-08-28T10:00:00.005Z",
    );
  });

  it("normalises a non-UTC input to UTC", () => {
    expect(toUtcIsoString(new Date("2026-08-28T12:00:00.000+02:00"))).toBe(
      "2026-08-28T10:00:00.000Z",
    );
  });
});

describe("fixedClock", () => {
  it("returns the same instant on every read", () => {
    const clock = fixedClock(new Date("2026-08-28T10:00:00.000Z"));
    expect(toUtcIsoString(clock.now())).toBe("2026-08-28T10:00:00.000Z");
    expect(toUtcIsoString(clock.now())).toBe("2026-08-28T10:00:00.000Z");
  });

  it("hands out copies, so a caller cannot mutate the frozen instant", () => {
    const clock = fixedClock(new Date("2026-08-28T10:00:00.000Z"));
    clock.now().setFullYear(1999);
    expect(toUtcIsoString(clock.now())).toBe("2026-08-28T10:00:00.000Z");
  });

  it("is unaffected by later mutation of the instant it was built from", () => {
    const instant = new Date("2026-08-28T10:00:00.000Z");
    const clock = fixedClock(instant);
    instant.setFullYear(1999);
    expect(toUtcIsoString(clock.now())).toBe("2026-08-28T10:00:00.000Z");
  });
});
