import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool, PoolClient } from "pg";
import {
  createPool,
  createTransactionalDatabase,
  withTransaction,
  type DatabaseConfig,
  type QueryResultLike,
} from "../../src/repositories/pool";

const config: DatabaseConfig = {
  url: "postgres://taskbridge:dummy@localhost:5432/taskbridge",
  maxConnections: 7,
  ssl: true,
};

// `new Pool(...)` does not open a socket, so these assertions never touch a
// database. Each pool is still ended, so no handle outlives the test.
let pools: Pool[] = [];

function build(overrides: Partial<DatabaseConfig> = {}): Pool {
  const pool = createPool({ ...config, ...overrides });
  pools.push(pool);
  return pool;
}

afterEach(async () => {
  await Promise.all(pools.map((pool) => pool.end()));
  pools = [];
});

describe("createPool", () => {
  it("applies the configured connection ceiling and bounded timeouts", () => {
    const { options } = build();

    expect(options.max).toBe(7);
    expect(options.connectionString).toBe(config.url);
    expect(options.statement_timeout).toBe(10_000);
    expect(options.connectionTimeoutMillis).toBe(5_000);
    expect(options.idleTimeoutMillis).toBe(30_000);
  });

  it("verifies the server certificate whenever TLS is enabled", () => {
    expect(build({ ssl: true }).options.ssl).toEqual({ rejectUnauthorized: true });
  });

  it("disables TLS only when explicitly configured off", () => {
    expect(build({ ssl: false }).options.ssl).toBe(false);
  });

  it("never disables certificate verification while TLS is on", () => {
    const { ssl } = build({ ssl: true }).options;
    expect(ssl).not.toBe(true);
    expect(ssl).not.toMatchObject({ rejectUnauthorized: false });
  });
});

/** Minimal `PoolClient` stand-in that records the statements it is given. */
function stubClient(failOn?: string): {
  client: PoolClient;
  statements: string[];
  released: () => number;
} {
  const statements: string[] = [];
  let releases = 0;

  const query = vi.fn(async (text: string): Promise<QueryResultLike> => {
    statements.push(text);
    if (failOn !== undefined && text === failOn) {
      throw new Error(`statement failed: ${text}`);
    }
    return { rows: [], rowCount: 0 };
  });

  const client: PoolClient = Object.assign(Object.create(null), {
    query,
    release: () => {
      releases += 1;
    },
  });

  return { client, statements, released: () => releases };
}

function stubPool(client: PoolClient): Pool {
  return Object.assign(Object.create(null), {
    connect: () => Promise.resolve(client),
    query: (text: string) => client.query(text),
  });
}

describe("withTransaction", () => {
  it("wraps the work in BEGIN and COMMIT", async () => {
    const { client, statements } = stubClient();

    const result = await withTransaction(stubPool(client), async (database) => {
      await database.query("SELECT 1");
      return "done";
    });

    expect(result).toBe("done");
    expect(statements).toEqual(["BEGIN", "SELECT 1", "COMMIT"]);
  });

  it("rolls back and rethrows when the work fails", async () => {
    const { client, statements } = stubClient();
    const failure = new Error("business rule violated");

    await expect(
      withTransaction(stubPool(client), () => Promise.reject(failure)),
    ).rejects.toBe(failure);

    expect(statements).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("releases the client on success", async () => {
    const { client, released } = stubClient();
    await withTransaction(stubPool(client), () => Promise.resolve(null));
    expect(released()).toBe(1);
  });

  it("releases the client on failure", async () => {
    const { client, released } = stubClient();
    await withTransaction(stubPool(client), () => Promise.reject(new Error("boom"))).catch(
      () => undefined,
    );
    expect(released()).toBe(1);
  });

  it("surfaces the original failure even when the rollback also fails", async () => {
    // By this point the connection is unusable; the original error is the useful one.
    const { client, released } = stubClient("ROLLBACK");
    const failure = new Error("the real problem");

    await expect(withTransaction(stubPool(client), () => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    expect(released()).toBe(1);
  });

  it("propagates a COMMIT failure", async () => {
    const { client, released } = stubClient("COMMIT");

    await expect(
      withTransaction(stubPool(client), () => Promise.resolve("value")),
    ).rejects.toThrowError(/COMMIT/);
    expect(released()).toBe(1);
  });
});

describe("createTransactionalDatabase", () => {
  it("delegates a plain query to the pool", async () => {
    const { client, statements } = stubClient();
    const database = createTransactionalDatabase(stubPool(client));

    await database.query("SELECT 1", [1]);

    expect(statements).toEqual(["SELECT 1"]);
  });

  it("supplies an empty parameter list when none is given", async () => {
    const { client, statements } = stubClient();
    const database = createTransactionalDatabase(stubPool(client));

    await database.query("SELECT now()");

    expect(statements).toEqual(["SELECT now()"]);
  });

  it("runs a transaction on a dedicated client", async () => {
    const { client, statements } = stubClient();
    const database = createTransactionalDatabase(stubPool(client));

    await database.transaction(async (inner) => {
      await inner.query("UPDATE something");
    });

    expect(statements).toEqual(["BEGIN", "UPDATE something", "COMMIT"]);
  });
});
