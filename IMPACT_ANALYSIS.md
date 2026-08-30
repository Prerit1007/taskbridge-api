# Impact Analysis

## What changed

Additive only. New: `src/domain/expense.ts`, `src/services/expenseBalanceService.ts`,
`src/services/expenseService.ts`, `src/repositories/expenseRepository.ts`,
`src/routes/expenses.ts`, `migrations/003_expense_splitting.sql`, and five new
test files (157 tests). Modified (existing files, small targeted changes):
`src/domain/errors.ts` (+`ExpenseNotFoundError`), `src/http/errorMapping.ts`
(+mapping for that error; generalized one shared message — see Risks),
`src/app.ts`/`src/index.ts` (wiring), `src/services/expenseBalanceService.ts`'s
input type (widened, non-breaking), `tests/support/fakes.ts` (+expense test
doubles), `tests/routes/transactions.test.ts` (updated for the new required
`expenseService` dependency). No existing endpoint's request/response
contract changed.

## Risks & trade-offs

- **Unverified concurrency behaviour.** The per-payer advisory lock in
  `PostgresExpenseRepository.insertWithParticipantsIfAbsent` mirrors the
  already-tested transaction repository's pattern, but has only run against a
  stubbed `pg` client in this environment (no PostgreSQL instance available).
  If lock behavior differs under real concurrent load, the first production
  race could surface as a duplicate expense or a `500` instead of a `409`.
  **Mitigation before merge:** run the existing `describe.skipIf(!DATABASE_URL)`
  integration suite against a real database.
- **Payer-only ownership model.** A non-payer participant cannot use
  `GET /users/:userId/expenses/:expenseId/balances` to see their own share —
  the endpoint is scoped to the payer's own expenses, mirroring the
  transaction ledger. This may not match end-user expectations for a
  genuinely *shared* expense (see peer review comment in `REVIEW.md`).
- **Shared error-message change.** `IDEMPOTENCY_KEY_TOMBSTONED`'s
  client-facing message was generalized from "deleted transaction" to
  "deleted resource" so it stays accurate for expenses too. This is a small,
  intentional behavior change to an already-shipped error code's wording
  (not its status code or `code` field), worth a reviewer's explicit sign-off.
- **No correction/deletion path for expenses.** Only creation and balance
  lookup exist; the schema has tombstone columns anticipating a future
  delete, but no service method or route uses them yet.

## Coverage impact

`npm run test:coverage`: 100% statements (573/573), 100% branches (161/161),
100% functions (157/157), 100% lines (561/561) across the full repository
after this work, meeting CLAUDE.md's ≥80%-lines / 100%-branch-on-money-and-
authorization-logic thresholds.
