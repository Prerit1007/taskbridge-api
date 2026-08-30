# Expense Splitting — Feature Specification

Reflects the implementation actually present in `src/domain/expense.ts`,
`src/services/expenseBalanceService.ts`, `src/services/expenseService.ts`,
`src/repositories/expenseRepository.ts`, `src/routes/expenses.ts`, and
`migrations/003_expense_splitting.sql`.

## 1. Domain model (`src/domain/expense.ts`)

```
Expense {
  id, payerId, amountMinor, currency, description,
  participants: ExpenseParticipant[],
  idempotencyKey, createdAt, deletedAt, deletedBy
}
ExpenseParticipant { userId, shareMinor }
```

- `amountMinor` is an integer minor unit; `currency` is one of the closed
  allowlist codes in `src/domain/currency.ts` (`GBP`, `USD`, `EUR`, `JPY`,
  `KWD`). No floating-point arithmetic anywhere on money.
- `participants` is 2–50 entries, each a unique `userId` (enforced by
  `createExpenseCommandSchema`).
- Append-only: `deletedAt`/`deletedBy` form a tombstone pair; there is no
  update path for any other field.

## 2. Equal split (`splitEqually`)

Divides `amountMinor` by `participantIds.length` using integer division; the
remainder (always `< participant count`) is distributed one minor unit at a
time to the first participants in the given order. Shares always sum to
exactly `amountMinor`, including when the amount does not divide evenly.

## 3. Balance calculation (`ExpenseBalanceService.calculate`)

Given `{ payerId, amountMinor, currency, participantIds }`:
- Computes each participant's share via `splitEqually`.
- Computes each user's net balance relative to the payer: the payer is
  credited the full amount, each participant is debited their share
  (`netBalancesForShares`). If the payer is also a participant, these
  collapse into one entry.
- Result always sums to exactly zero.

## 4. Idempotency

`Idempotency-Key` header is required on create. Retrying with the same key and
identical payload replays the original result (`200`); a different payload
with the same key is refused (`409 IDEMPOTENCY_KEY_REUSED`); a key that
resolves to a tombstoned expense is refused (`409 IDEMPOTENCY_KEY_TOMBSTONED`).
Sameness is checked field-by-field via a comparator table
(`FINGERPRINTED_EXPENSE_COMMAND_FIELDS`) so a new command field can't silently
stop being covered.

## 5. Persistence (`PostgresExpenseRepository`)

- `expenses` + `expense_participants` tables (migration `003`), both
  append-only (trigger-enforced); `expenses` currency is a foreign key into
  the existing `currencies` table.
- Insert is wrapped in a transaction with a per-payer
  `pg_advisory_xact_lock`, taken before the idempotency-key lookup, so a
  concurrent duplicate request is serialized rather than racing MVCC
  snapshots.
- All raw driver errors are translated via `toRepositoryError` before leaving
  the repository — no SQLSTATE, table name, or row value ever reaches a log
  or a response.

## 6. HTTP API (`src/routes/expenses.ts`)

### `POST /api/users/:userId/expenses`
- Requires `Idempotency-Key` header.
- Body (`application/json`, `strictObject` — unknown fields rejected):
  `{ payerId, amountMinor, currency, description?, participantIds }`.
  `payerId` must equal the path `:userId`.
- `201` on create / `200` on replay, body: `{ expense, balances }`.
- `400` — validation failure (malformed body, unsupported currency,
  non-positive/non-integer amount, <2 or duplicate participants, missing
  Idempotency-Key, `payerId` ≠ path `userId`).
- `403` — authenticated caller is neither the target user nor an admin-scoped actor.
- `409` — idempotency key reused with a different payload, or resolves to a tombstone.
- `500`/`503` — unexpected/transient failure.

### `GET /api/users/:userId/expenses/:expenseId/balances`
- `200` — `{ payerId, amountMinor, currency, balances: [{ userId, shareMinor, netBalanceMinor }] }`.
- `400` — malformed path `userId` or `expenseId`.
- `403` — authenticated caller is neither the target user nor an admin-scoped actor.
- `404 EXPENSE_NOT_FOUND` — no such expense, the expense was paid by a
  different user than the path `userId`, or it is tombstoned. These three
  cases are deliberately indistinguishable to the caller.

## 7. Authorization model

Ownership of an expense, for routing purposes, is its **payer** — the same
model the transaction ledger uses for its owning `userId`. A participant who
is not the payer cannot use these endpoints to view their own balance (see
[IMPACT_ANALYSIS.md](IMPACT_ANALYSIS.md) for the trade-off this implies).

## 8. Out of scope for this implementation

- No expense correction or deletion endpoint (tombstone columns exist for a
  future one).
- No listing endpoint for a user's expenses (only single-expense balance
  lookup by id).
- No live-database verification of the advisory lock or triggers (integration
  tests exist but are skipped without `DATABASE_URL`).

## 9. Test coverage

157 tests across `tests/domain/expense.test.ts`,
`tests/services/expenseBalanceService.test.ts`,
`tests/services/expenseService.test.ts`,
`tests/repositories/expenseRepository.test.ts`, and
`tests/routes/expenses.test.ts`, covering: equal and uneven splits, integer
remainder conservation, payer net balance (payer-as-participant and
payer-outside-participants), splits across more than two participants,
invalid-input validation at both the domain and API layer, idempotency
replay/reuse/tombstone, authorization (self/admin/forbidden/not-found), and
error-code/status mapping. All 530 tests in the full suite pass; 100%
statement/branch/function/line coverage measured by `npm run test:coverage`.
