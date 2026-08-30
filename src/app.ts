import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import type { IdGenerator } from "./domain/id";
import type { Logger } from "./domain/logger";
import { notFoundResponse, toErrorResponse } from "./http/errorMapping";
import { authenticate, type Authenticator } from "./middleware/authenticate";
import { correlationId, requireCorrelationId } from "./middleware/requestState";
import { createExpensesRouter } from "./routes/expenses";
import { healthRouter } from "./routes/health";
import { createTransactionsRouter } from "./routes/transactions";
import { tasksRouter } from "./routes/tasks";
import type { ExpenseService } from "./services/expenseService";
import type { TransactionService } from "./services/transactionService";

/** Blunts resource exhaustion via oversized bodies (CLAUDE.md §4). */
const BODY_LIMIT = "100kb";

export interface AppDependencies {
  readonly transactionService: TransactionService;
  readonly expenseService: ExpenseService;
  readonly authenticator: Authenticator;
  readonly logger: Logger;
  readonly ids: IdGenerator;
}

/** Fields safe to log from an arbitrary thrown value; excludes driver-specific keys. */
function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  return { name: "NonError", message: String(error) };
}

/**
 * Composition root. Assembles middleware and routers and returns the app; it never
 * listens, so tests can drive it with Supertest without binding a port.
 */
export function createApp(dependencies: AppDependencies): Express {
  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: BODY_LIMIT }));
  app.use(correlationId(dependencies.ids));

  // Liveness only; the one reviewed public endpoint.
  app.use("/health", healthRouter);

  // Legacy placeholder router, unauthenticated. Pre-existing; see CLAUDE.md §4.
  app.use("/api/tasks", tasksRouter);

  app.use(
    "/api",
    authenticate(dependencies.authenticator),
    createTransactionsRouter(dependencies.transactionService),
    createExpensesRouter(dependencies.expenseService),
  );

  // 404 fallback
  app.use((req: Request, res: Response) => {
    const response = notFoundResponse(requireCorrelationId(req));
    res.status(response.status).json(response.body);
  });

  // Centralized error handler: logs the full error server-side and returns a
  // generic, non-revealing body. Nothing from the database or a stack trace is
  // serialized to the client.
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const correlation = requireCorrelationId(req);
    const response = toErrorResponse(err, correlation);
    const logger = dependencies.logger.child({ correlationId: correlation });

    const fields = {
      status: response.status,
      code: response.body.error.code,
      method: req.method,
      path: req.path,
      error: describeError(err),
    };

    if (response.status >= 500) {
      logger.error(fields, "request failed");
    } else {
      logger.warn(fields, "request rejected");
    }

    res.status(response.status).json(response.body);
  });

  return app;
}
