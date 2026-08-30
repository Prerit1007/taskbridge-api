import { createApp } from "./app";
import { loadConfig } from "./config";
import { systemClock } from "./domain/clock";
import { createUuidV7Generator } from "./domain/id";
import { createLogger } from "./logger";
import { createFailClosedAuthenticator } from "./middleware/authenticate";
import { PostgresExpenseRepository } from "./repositories/expenseRepository";
import { createPool, createTransactionalDatabase } from "./repositories/pool";
import { PostgresTransactionRepository } from "./repositories/transactionRepository";
import { ExpenseBalanceService } from "./services/expenseBalanceService";
import { ExpenseService } from "./services/expenseService";
import { TransactionService } from "./services/transactionService";

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;
const SHUTDOWN_TIMEOUT_MILLISECONDS = 10_000;

async function main(): Promise<void> {
  // Read and validate configuration before anything else, so a misconfigured
  // deployment fails immediately instead of at the first request.
  const config = loadConfig(process.env);
  const logger = createLogger(config.logging);
  const pool = createPool(config.database);

  // Fail fast on an unreachable database rather than starting up and serving 500s.
  const probe = await pool.connect();
  try {
    await probe.query("SELECT 1");
  } finally {
    probe.release();
  }

  const clock = systemClock;
  const ids = createUuidV7Generator(clock);

  const database = createTransactionalDatabase(pool);

  const transactionService = new TransactionService({
    repository: new PostgresTransactionRepository(database),
    clock,
    ids,
    logger,
  });

  const expenseService = new ExpenseService({
    repository: new PostgresExpenseRepository(database),
    balances: new ExpenseBalanceService(),
    clock,
    ids,
    logger,
  });

  const app = createApp({
    transactionService,
    expenseService,
    // Fails closed until a real authenticator is wired in. See §4 of CLAUDE.md.
    authenticator: createFailClosedAuthenticator(logger),
    logger,
    ids,
  });

  const server = app.listen(config.port, () => {
    logger.info({ port: config.port, environment: config.environment }, "listening");
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "shutting down");

    const timer = setTimeout(() => {
      logger.error({ signal }, "graceful shutdown timed out; exiting");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MILLISECONDS);
    timer.unref();

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      await pool.end();
      logger.info({ signal }, "shutdown complete");
    } catch (error: unknown) {
      logger.error({ signal, error }, "shutdown failed");
      process.exit(1);
    }
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }
}

main().catch((error: unknown) => {
  // The logger may not exist yet if configuration failed, so this is the one place
  // that writes to stderr directly. The message is operator-facing and local.
  process.stderr.write(`taskbridge-api failed to start: ${String(error)}\n`);
  process.exit(1);
});
