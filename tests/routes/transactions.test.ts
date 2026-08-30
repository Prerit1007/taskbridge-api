import type { Express } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { fixedClock } from "../../src/domain/clock";
import { sequenceIdGenerator } from "../../src/domain/id";
import { TRANSACTIONS_ADMIN_SCOPE, type AuthContext } from "../../src/domain/requestContext";
import type { Authenticator } from "../../src/middleware/authenticate";
import { CORRELATION_ID_HEADER } from "../../src/middleware/requestState";
import {
  RepositoryIntegrityError,
  TransientDatabaseError,
} from "../../src/repositories/errors";
import { ExpenseBalanceService } from "../../src/services/expenseBalanceService";
import { ExpenseService } from "../../src/services/expenseService";
import { TransactionService } from "../../src/services/transactionService";
import {
  ACTOR_A,
  ACTOR_ADMIN,
  FakeExpenseRepository,
  FakeTransactionRepository,
  ID_POOL,
  RecordingLogger,
  ThrowingExpenseRepository,
  ThrowingTransactionRepository,
  USER_A,
  USER_B,
  authContext,
  countingIdGenerator,
  malformedAuthenticator,
  rejectingAuthenticator,
  stubAuthenticator,
} from "../support/fakes";

const NOW = new Date("2026-08-28T10:00:00.000Z");
const KEY = "key-00000001";
const IDEMPOTENCY_HEADER = "Idempotency-Key";

const validBody = {
  userId: USER_A,
  amountMinor: 12_345,
  currency: "GBP",
  direction: "debit",
  description: "Invoice 4417",
};

const adminActor: AuthContext = {
  actorId: ACTOR_ADMIN,
  userId: USER_B,
  scopes: [TRANSACTIONS_ADMIN_SCOPE],
};

let app: Express;
let repository: FakeTransactionRepository;
let logger: RecordingLogger;

function build(authenticator: Authenticator = stubAuthenticator(authContext())): void {
  repository = new FakeTransactionRepository();
  logger = new RecordingLogger();
  const transactionService = new TransactionService({
    repository,
    clock: fixedClock(NOW),
    ids: sequenceIdGenerator(ID_POOL),
    logger,
  });
  const expenseService = new ExpenseService({
    repository: new FakeExpenseRepository(),
    balances: new ExpenseBalanceService(),
    clock: fixedClock(NOW),
    ids: sequenceIdGenerator(ID_POOL),
    logger,
  });

  app = createApp({
    transactionService,
    expenseService,
    authenticator,
    logger,
    ids: countingIdGenerator(),
  });
}

/** Builds an app whose store always fails, to exercise the boundary's 5xx paths. */
function buildFailing(failure: unknown): void {
  logger = new RecordingLogger();
  app = createApp({
    transactionService: new TransactionService({
      repository: new ThrowingTransactionRepository(failure),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger,
    }),
    expenseService: new ExpenseService({
      repository: new ThrowingExpenseRepository(failure),
      balances: new ExpenseBalanceService(),
      clock: fixedClock(NOW),
      ids: sequenceIdGenerator(ID_POOL),
      logger,
    }),
    authenticator: stubAuthenticator(authContext()),
    logger,
    ids: countingIdGenerator(),
  });
}

beforeEach(() => {
  build();
});

function post(userId = USER_A) {
  return request(app).post(`/api/users/${userId}/transactions`);
}

describe("POST /api/users/:userId/transactions", () => {
  it("creates an entry and answers 201", async () => {
    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      userId: USER_A,
      amountMinor: 12_345,
      currency: "GBP",
      direction: "debit",
      description: "Invoice 4417",
      createdAt: "2026-08-28T10:00:00.000Z",
    });
    expect(response.headers.location).toContain(`/api/users/${USER_A}/transactions/`);
  });

  it("does not expose internal fields", async () => {
    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    // Another client's chosen reference, and an internal staff principal.
    expect(response.body).not.toHaveProperty("idempotencyKey");
    expect(response.body).not.toHaveProperty("deletedBy");
    expect(response.body).not.toHaveProperty("deletedAt");
  });

  it("answers 200 on a replay rather than creating a second entry", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    const replay = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(replay.status).toBe(200);
    expect(repository.allRows()).toHaveLength(1);
  });

  it("answers 409 when the key is reused with a different payload", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor: 999 });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("answers 409 when the key belongs to a deleted entry", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    await request(app).delete(`/api/users/${USER_A}/transactions`);

    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("IDEMPOTENCY_KEY_TOMBSTONED");
  });

  it("answers 400 when the Idempotency-Key header is absent", async () => {
    const response = await post().send(validBody);

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("answers 400 when the body userId disagrees with the path", async () => {
    build(stubAuthenticator(adminActor));
    const response = await post(USER_A)
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, userId: USER_B });

    expect(response.status).toBe(400);
    expect(response.body.error.fields).toContain("userId");
  });

  it.each(["ABC", "XXX", "BTC", "usd1"])("answers 400 for the currency %s", async (currency) => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, currency });

    expect(response.status).toBe(400);
    expect(response.body.error.fields).toContain("currency");
  });

  it.each([0, -1, 1.5])("answers 400 for the amount %s", async (amountMinor) => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, amountMinor });

    expect(response.status).toBe(400);
  });

  it("answers 400, not 500, for a malformed path userId", async () => {
    const response = await request(app)
      .post("/api/users/not-a-uuid/transactions")
      .set(IDEMPOTENCY_HEADER, KEY)
      .send(validBody);

    expect(response.status).toBe(400);
  });

  it("answers 400 for an unknown body field", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, isSettled: true });

    expect(response.status).toBe(400);
  });

  it("answers 400 for malformed JSON instead of 500", async () => {
    const response = await post()
      .set(IDEMPOTENCY_HEADER, KEY)
      .set("Content-Type", "application/json")
      .send("{ not json");

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("BAD_REQUEST");
  });

  it("answers 403 when acting on another user", async () => {
    const response = await request(app)
      .post(`/api/users/${USER_B}/transactions`)
      .set(IDEMPOTENCY_HEADER, KEY)
      .send({ ...validBody, userId: USER_B });

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("FORBIDDEN");
  });

  it("lets an admin post for another user", async () => {
    build(stubAuthenticator(adminActor));
    const response = await post(USER_A).set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(201);
  });
});

describe("GET /api/users/:userId/transactions", () => {
  beforeEach(async () => {
    await post().set(IDEMPOTENCY_HEADER, "key-00000001").send(validBody);
    await post()
      .set(IDEMPOTENCY_HEADER, "key-00000002")
      .send({ ...validBody, amountMinor: 500, direction: "credit" });
  });

  it("returns the user's entries", async () => {
    const response = await request(app).get(`/api/users/${USER_A}/transactions`);

    expect(response.status).toBe(200);
    expect(response.body.transactions).toHaveLength(2);
  });

  it("accepts the string pagination a query string actually produces", async () => {
    const response = await request(app).get(`/api/users/${USER_A}/transactions?limit=1&offset=1`);

    expect(response.status).toBe(200);
    expect(response.body.transactions).toHaveLength(1);
  });

  it.each(["limit=abc", "limit=0", "limit=201", "offset=-1", "limit=1.5"])(
    "answers 400 for the query %s",
    async (query) => {
      const response = await request(app).get(`/api/users/${USER_A}/transactions?${query}`);
      expect(response.status).toBe(400);
    },
  );

  it("answers 400 for an unknown query parameter", async () => {
    const response = await request(app).get(`/api/users/${USER_A}/transactions?page=2`);
    expect(response.status).toBe(400);
  });

  it("answers 403 for another user's entries", async () => {
    const response = await request(app).get(`/api/users/${USER_B}/transactions`);
    expect(response.status).toBe(403);
  });

  it("answers 400, not 500, for a malformed path userId", async () => {
    const response = await request(app).get("/api/users/12345/transactions");
    expect(response.status).toBe(400);
  });

  it("omits tombstoned entries after a delete-all", async () => {
    await request(app).delete(`/api/users/${USER_A}/transactions`);
    const response = await request(app).get(`/api/users/${USER_A}/transactions`);

    expect(response.body.transactions).toEqual([]);
  });
});

describe("DELETE /api/users/:userId/transactions", () => {
  it("reports the count and that the sweep drained", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    const response = await request(app).delete(`/api/users/${USER_A}/transactions`);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ deletedCount: 1, drained: true });
  });

  it("is idempotent", async () => {
    await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);
    await request(app).delete(`/api/users/${USER_A}/transactions`);
    const second = await request(app).delete(`/api/users/${USER_A}/transactions`);

    expect(second.body.deletedCount).toBe(0);
  });

  it("answers 403 for another user", async () => {
    const response = await request(app).delete(`/api/users/${USER_B}/transactions`);
    expect(response.status).toBe(403);
  });
});

describe("authentication", () => {
  it("answers 401 when no credentials are presented", async () => {
    build(rejectingAuthenticator());
    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe("UNAUTHENTICATED");
  });

  it.each(["svc-reconciler", "", "12345"])(
    "answers 401, not 500, when the authenticator yields the malformed actorId %o",
    async (actorId) => {
      build(malformedAuthenticator({ actorId, userId: USER_A, scopes: [] }));
      const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

      expect(response.status).toBe(401);
    },
  );

  it("answers 401 when the authenticator yields a malformed userId", async () => {
    build(malformedAuthenticator({ actorId: ACTOR_A, userId: "nope", scopes: [] }));
    const response = await request(app).get(`/api/users/${USER_A}/transactions`);

    expect(response.status).toBe(401);
  });

  it("requires authentication even for an unknown path under /api", async () => {
    build(rejectingAuthenticator());
    const response = await request(app).get("/api/users/unknown/nonsense");

    expect(response.status).toBe(401);
  });

  it("leaves /health public", async () => {
    build(rejectingAuthenticator());
    expect((await request(app).get("/health")).status).toBe(200);
  });
});

describe("error responses", () => {
  it("uses the uniform body shape", async () => {
    const response = await post().send(validBody);

    expect(Object.keys(response.body)).toEqual(["error"]);
    expect(response.body.error).toMatchObject({
      code: "VALIDATION_FAILED",
      message: expect.any(String),
      correlationId: expect.any(String),
    });
  });

  it("answers 404 with the same shape for an unknown path", async () => {
    const response = await request(app).get("/nope");

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("NOT_FOUND");
  });

  it("never returns a stack trace or SQL fragment", async () => {
    const responses = [
      await post().send(validBody),
      await request(app).get(`/api/users/${USER_B}/transactions`),
      await request(app).get("/nope"),
      await request(app).get(`/api/users/${USER_A}/transactions?limit=abc`),
    ];

    for (const response of responses) {
      const serialized = JSON.stringify(response.body);
      expect(serialized).not.toContain("at ");
      expect(serialized).not.toContain("SELECT");
      expect(serialized).not.toContain("transactions.");
      expect(serialized).not.toContain("node_modules");
    }
  });

  it("logs a rejected request at warn rather than error", async () => {
    await post().send(validBody);

    const line = logger.find("request rejected");
    expect(line?.level).toBe("warn");
    expect(line?.fields).toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
  });

  it("answers a generic 500 and logs at error when the store fails unexpectedly", async () => {
    buildFailing(new RepositoryIntegrityError("row failed validation for column(s): amount_minor"));

    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe("INTERNAL_ERROR");
    // The operator-facing detail is logged, never returned.
    expect(JSON.stringify(response.body)).not.toContain("amount_minor");
    expect(logger.find("request failed")?.level).toBe("error");
  });

  it("answers 503 for a transient database failure, so the client knows to retry", async () => {
    buildFailing(new TransientDatabaseError("deadlock detected"));

    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe("SERVICE_UNAVAILABLE");
  });

  it("survives a thrown non-Error value", async () => {
    buildFailing("a bare string, thrown by something careless");

    const response = await post().set(IDEMPOTENCY_HEADER, KEY).send(validBody);

    expect(response.status).toBe(500);
    expect(logger.find("request failed")?.fields).toMatchObject({
      error: { name: "NonError" },
    });
  });
});

describe("correlation id", () => {
  it("mints one and echoes it in the response header and error body", async () => {
    const response = await post().send(validBody);

    const header = response.headers[CORRELATION_ID_HEADER];
    expect(header).toBeTypeOf("string");
    expect(response.body.error.correlationId).toBe(header);
  });

  it("propagates a well-formed inbound value", async () => {
    const response = await post().set(CORRELATION_ID_HEADER, "upstream-abc123").send(validBody);

    expect(response.body.error.correlationId).toBe("upstream-abc123");
  });

  it("replaces an unusable inbound value instead of failing the request", async () => {
    const response = await post()
      .set(CORRELATION_ID_HEADER, "has spaces and <angle> brackets")
      .send(validBody);

    expect(response.body.error.correlationId).not.toContain(" ");
    expect(response.body.error.correlationId).not.toContain("<");
  });
});
