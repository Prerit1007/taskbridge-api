# Architecture

## Module relationship

The Transaction ledger and Expense Splitting modules are structurally
parallel but functionally independent: each owns its own domain types,
repository, service, and routes, and neither imports the other's internals.
They share only cross-cutting infrastructure — the `Database`/
`TransactionalDatabase` ports (`src/repositories/pool.ts`), the
`Authenticator`/`RequestContext` model (`src/middleware/authenticate.ts`,
`src/domain/requestContext.ts`), the centralized error mapping
(`src/http/errorMapping.ts`), and the currency allowlist
(`src/domain/currency.ts`). A defect in one module cannot silently propagate
into the other, while both remain visibly consistent to a developer moving
between them.

## Layered architecture and data flow

Every request flows in one direction through four layers:

```
route → service → repository → domain model
```

- **Routes** (`routes/transactions.ts`, `routes/expenses.ts`) parse and
  validate input, call exactly one service method, and serialize the result.
  No SQL and no business rule lives here.
- **Services** (`transactionService.ts`, `expenseService.ts`) hold
  authorization, idempotency, and orchestration logic. They import no
  database driver.
- **Repositories** (`transactionRepository.ts`, `expenseRepository.ts`) are
  the only layer touching `pg`. They translate raw driver errors into
  domain-safe ones (`postgresErrors.ts`) before anything can leave.
- **Domain** (`transaction.ts`, `expense.ts`, `currency.ts`) defines types,
  Zod schemas, and pure functions (`splitEqually`, `netBalancesForShares`)
  with no outward dependencies. Dependencies point strictly inward; `express`
  types never appear outside `routes/` and `app.ts`.

## Why this architecture suits a fintech application

The separation makes money-correctness properties enforceable and auditable
at a single, testable boundary: currency/amount validation happens once in
the domain layer, authorization happens once in the service layer before any
query runs, and SQL injection risk is eliminated by confining all queries to
parameterized statements in one layer. Append-only storage with tombstone
deletion (never `DELETE`) preserves the audit trail financial records
require, enforced redundantly by both application code and a database
trigger — so the invariant survives an application bug, not just a code
review.

## Key design decisions

- **Integer minor units with an explicit `CurrencyCode`** (never a bare
  `number`) so an amount can't be misinterpreted across currencies with
  different exponents (JPY has 0 decimal places, KWD has 3).
- **Per-payer/per-user advisory lock** (`pg_advisory_xact_lock`) around the
  idempotent-insert read-then-write, so a concurrent duplicate request is
  serialized rather than racing PostgreSQL's MVCC snapshot semantics.
- **`Idempotency-Key`-based replay semantics**, shared by both modules via the
  same comparator-table fingerprinting pattern, so retries are safe and a
  reused key with a different payload is refused rather than silently
  accepted.
- **Reused raw `pg` and the existing layering** rather than introducing an
  ORM for the new feature, keeping one persistence pattern in the codebase
  instead of two to audit and maintain.
- **Payer-as-owner authorization model** for expenses, mirroring the
  transaction ledger's single-owner model, at the cost of non-payer
  participants being unable to view their own balance through this API (see
  [IMPACT_ANALYSIS.md](IMPACT_ANALYSIS.md)).
