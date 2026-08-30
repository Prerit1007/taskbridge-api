import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { authenticate, createFailClosedAuthenticator } from "../../src/middleware/authenticate";
import { requireCorrelationId, requireRequestContext } from "../../src/middleware/requestState";
import { RecordingLogger } from "../support/fakes";

function failingErrorHandler(): express.ErrorRequestHandler {
  return (err: unknown, _req, res, _next) => {
    if (err instanceof Error) {
      res.status(401).json({ name: err.name });
      return;
    }
    res.status(500).json({ name: "NonError" });
  };
}

describe("createFailClosedAuthenticator", () => {
  it("rejects every request, so an unconfigured deployment cannot serve the ledger", async () => {
    const app = express();
    app.use(authenticate(createFailClosedAuthenticator(new RecordingLogger())));
    app.get("/protected", (_req, res) => {
      res.json({ reached: true });
    });
    app.use(failingErrorHandler());

    const response = await request(app).get("/protected");

    expect(response.status).toBe(401);
    expect(response.body.name).toBe("UnauthenticatedError");
  });

  it("logs at error on construction, because the deployment cannot serve traffic", () => {
    const logger = new RecordingLogger();
    createFailClosedAuthenticator(logger);

    const line = logger.lines[0];
    expect(line?.level).toBe("error");
    expect(line?.message).toContain("no authenticator is configured");
  });
});

describe("requireRequestContext", () => {
  it("throws when authentication middleware has not run", async () => {
    // A handler reaching this without authentication in front of it is a wiring bug.
    // Failing loudly is safer than treating the caller as anonymous.
    const app = express();
    app.get("/unprotected", (req, res) => {
      requireRequestContext(req);
      res.json({ reached: true });
    });
    app.use(
      (
        _err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        res.status(500).json({ failed: true });
      },
    );

    const response = await request(app).get("/unprotected");

    expect(response.status).toBe(500);
    expect(response.body).toEqual({ failed: true });
  });
});

describe("requireCorrelationId", () => {
  it("falls back to a placeholder when the middleware has not run", async () => {
    const app = express();
    app.get("/bare", (req, res) => {
      res.json({ correlationId: requireCorrelationId(req) });
    });

    const response = await request(app).get("/bare");

    expect(response.body.correlationId).toBe("unknown");
  });
});
