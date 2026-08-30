import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config";

const DUMMY_URL = "postgres://taskbridge:dummy@localhost:5432/taskbridge";

describe("loadConfig", () => {
  it("applies defaults around the required connection string", () => {
    expect(loadConfig({ DATABASE_URL: DUMMY_URL })).toEqual({
      environment: "development",
      port: 3000,
      database: { url: DUMMY_URL, maxConnections: 10, ssl: true },
      logging: { level: "info" },
    });
  });

  it("reads every supported variable", () => {
    expect(
      loadConfig({
        NODE_ENV: "production",
        PORT: "8080",
        DATABASE_URL: DUMMY_URL,
        DATABASE_POOL_MAX: "25",
        DATABASE_SSL: "false",
        LOG_LEVEL: "warn",
      }),
    ).toEqual({
      environment: "production",
      port: 8080,
      database: { url: DUMMY_URL, maxConnections: 25, ssl: false },
      logging: { level: "warn" },
    });
  });

  it("defaults database TLS to on, so a missing variable cannot silently disable it", () => {
    expect(loadConfig({ DATABASE_URL: DUMMY_URL }).database.ssl).toBe(true);
  });

  it("ignores unrelated environment variables", () => {
    expect(() => loadConfig({ DATABASE_URL: DUMMY_URL, HOMEPATH: "C:\\Users\\nobody" })).not.toThrow();
  });

  it("fails fast when the connection string is absent", () => {
    expect(() => loadConfig({})).toThrowError(/DATABASE_URL/);
  });

  it("fails fast when the connection string is empty", () => {
    expect(() => loadConfig({ DATABASE_URL: "" })).toThrowError(/DATABASE_URL/);
  });

  it.each([
    { PORT: "0" },
    { PORT: "70000" },
    { PORT: "not-a-port" },
    { DATABASE_POOL_MAX: "0" },
    { DATABASE_SSL: "yes" },
    { LOG_LEVEL: "verbose" },
    { NODE_ENV: "staging" },
  ])("rejects the malformed environment %o", (overrides) => {
    expect(() => loadConfig({ DATABASE_URL: DUMMY_URL, ...overrides })).toThrowError(
      /Invalid environment configuration/,
    );
  });

  it("never includes a value in the failure message, since one is a password", () => {
    try {
      loadConfig({ DATABASE_URL: DUMMY_URL, PORT: "not-a-port" });
      expect.unreachable("expected loadConfig to throw");
    } catch (error: unknown) {
      if (!(error instanceof Error)) {
        throw error;
      }
      expect(error.message).toBe("Invalid environment configuration for: PORT");
      expect(error.message).not.toContain("dummy");
      expect(error.message).not.toContain("not-a-port");
    }
  });
});
