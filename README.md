# TaskBridge API

A fintech-standard payments/financial-data API. Project conventions, technology
stack, and architecture rules are governed by [CLAUDE.md](CLAUDE.md) — that file
is the source of truth; this README summarizes the same facts for a human reader.

## Stack

TypeScript 5.7 (`strict: true`), Node.js 22, Express 5, Zod 4, Pino 10,
PostgreSQL via raw `pg` (no ORM), Vitest 4 + Supertest.

## Setup

```powershell
npm ci
copy .env.example .env   # fill in real values; .env is git-ignored
npm run build            # tsc -> dist/
npm run migrate          # applies migrations/*.sql in order
npm run dev               # tsx watch
```

## Implemented modules

### Transaction ledger
Append-only ledger of posted transactions, one entry per (`user_id`,
`idempotency_key`). See `src/domain/transaction.ts`,
`src/repositories/transactionRepository.ts`, `src/services/transactionService.ts`,
`src/routes/transactions.ts`.

- `POST /api/users/:userId/transactions` — requires `Idempotency-Key`.
- `GET /api/users/:userId/transactions?limit=&offset=`
- `DELETE /api/users/:userId/transactions` — tombstones (does not `DELETE`) all active entries.

### Expense Splitting
A payer settles a total amount, split equally across participants. See
`src/domain/expense.ts`, `src/services/expenseBalanceService.ts`,
`src/repositories/expenseRepository.ts`, `src/services/expenseService.ts`,
`src/routes/expenses.ts`, and `migrations/003_expense_splitting.sql`.
Full spec: [SPEC.md](SPEC.md). Architecture: [ARCHITECTURE.md](ARCHITECTURE.md).

- `POST /api/users/:userId/expenses` — requires `Idempotency-Key`; returns the
  created expense and its calculated balances.
- `GET /api/users/:userId/expenses/:expenseId/balances` — returns balances for
  an expense the requesting user paid for.

### Legacy / not yet remediated
`src/routes/tasks.ts` is an unauthenticated, in-memory placeholder router,
explicitly flagged in `CLAUDE.md` as needing a repository-backed rewrite before
it can be trusted. It was **not** touched in this work.

## Testing

```powershell
npm run typecheck        # tsc --noEmit + tsconfig.test.json
npm test                 # vitest run
npm run test:coverage    # enforces thresholds in vitest.config.mts
npm run build             # confirms dist/ excludes tests
```

Current results (last run in this session): **530 tests passed, 9 skipped**
(20 files: 19 passed, 1 skipped), typecheck clean, build clean, coverage 100%
statements/branches/functions/lines. The 9 skipped tests are the
`DATABASE_URL`-gated integration suite (`tests/integration/*.pg.test.ts`),
which require a live PostgreSQL instance not available in this environment.

Integration tests, when a database is available:

```powershell
$env:DATABASE_URL="postgres://..."; npm run migrate; npm test
```

## Documentation index

| File | Contents |
|---|---|
| [CLAUDE.md](CLAUDE.md) | Binding project conventions (stack, architecture, security, testing rules) — pre-existing, unchanged by this work |
| [SPEC.md](SPEC.md) | Expense Splitting feature specification |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Module relationships, layering, data flow, design decisions |
| [REVIEW.md](REVIEW.md) | Self-review checklist and peer-review simulation |
| [IMPACT_ANALYSIS.md](IMPACT_ANALYSIS.md) | Risks and trade-offs |
| [PROMPTS.md](PROMPTS.md) | Prompt engineering documentation for the session's implementation prompts |
| [PR_DESCRIPTION.md](PR_DESCRIPTION.md) | Ready-to-paste PR description |
| [TOOL_STRATEGY.md](TOOL_STRATEGY.md) | Claude Code feature usage log, scenario responses, limitations encountered |
