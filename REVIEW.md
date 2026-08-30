# Review

## Self-Review Checklist

- [x] **No hardcoded secrets or PII in code.** No secrets, tokens, or
  connection strings introduced. Test fixtures use synthetic UUIDs
  (`tests/support/fakes.ts`), consistent with existing test data.
- [x] **All inputs validated.** Every request path goes through Zod
  `strictObject` schemas (`createExpenseCommandSchema`, `parseExpenseId`,
  `parseExpenseIdempotencyKey`) before reaching a service or database call —
  unknown fields, malformed UUIDs, non-positive/non-integer amounts, and
  duplicate participant ids are all rejected as `400`s.
- [x] **Error handling uses specific exceptions.** New failures use
  dedicated domain error classes (`ExpenseNotFoundError`, plus the existing
  `ValidationError`, `IdempotencyKeyReusedError`,
  `IdempotencyKeyTombstonedError`, `ConcurrentRequestError`), mapped
  centrally in `src/http/errorMapping.ts` rather than via generic throws or
  ad hoc status codes in handlers.
- [x] **Code follows CLAUDE.md standards.** No ORM/framework introduced;
  integer minor units throughout; `strict: true` types with explicit
  exported-function signatures; no `any`, no non-null assertions; structured
  logging via the injected `Logger` port; `Idempotency-Key` required on the
  mutating endpoint; append-only/tombstone table pattern.
- [x] **All Claude Code output reviewed before including.** Every new/changed
  file was checked against `npm run typecheck` and `vitest run` before being
  treated as done; two self-caught test bugs were fixed before results were
  reported (see `TOOL_STRATEGY.md`, Limitations table).
- [x] **Tests cover happy path, edge cases, and error scenarios.** Happy path
  (even/uneven splits, multi-participant), edge cases (remainder
  distribution, payer-not-a-participant, tombstoned lookups), and error
  scenarios (`400`/`403`/`404`/`409`/`500`/`503`) are all present — see
  `SPEC.md` §9.

## Peer Review Simulation

Three review comments as if reviewing a teammate's version of this feature:

| Comment # | Code Location (file + function/line) | What Should Change | Why (benefit or risk) |
|---|---|---|---|
| 1 | `src/services/expenseService.ts` — `getBalances` | Reconsider the ownership check: currently `expense.payerId !== targetUserId` is treated as not-found, meaning a participant who is *not* the payer can never view their own balance for a shared expense through this API. Either add an explicit "is this user a participant?" branch that's allowed to read balances, or document clearly that this endpoint is payer-only and participants need a different lookup path. | This is exactly the kind of business-logic edge case an AI-generated implementation can miss: the code compiles, is fully tested, and does what was literally specified ("load the expense... return the calculated balances"), but the *product* concept of a "shared" expense implies every participant has a legitimate interest in seeing what they owe — and as built, only the payer can. Left unnoticed, this becomes a support ticket or a follow-up feature request, not a bug ticket, which makes it easy for automated review to pass over. |
| 2 | `src/repositories/expenseRepository.ts` — `insertWithParticipantsIfAbsent` / `migrations/003_expense_splitting.sql` | Before merging to an environment with real concurrent traffic, run the existing `describe.skipIf(!DATABASE_URL)` integration suite against a live Postgres instance to confirm the per-payer advisory lock actually serializes competing inserts the way `transactionRepository`'s (tested) equivalent does. | The lock logic was written by analogy to already-verified code, but has only ever executed against a stubbed `pg` client in this session. Advisory lock semantics (namespace/key hashing, hold duration across the transaction, interaction with `ON CONFLICT`) are exactly the class of behavior that looks correct in a unit test and fails only under real contention — a risk worth closing before this handles money-adjacent writes at scale. |
| 3 | `src/repositories/expenseRepository.ts` — `findById` | `findById` issues two separate, unsynchronized queries (header row, then participant rows) rather than reading both inside one transaction/snapshot. Currently harmless because nothing can mutate an expense between the two reads, but flag this now so it isn't forgotten once a delete/edit endpoint is added. | If a future correction or deletion endpoint lands (the domain model already has tombstone columns anticipating this), a request could tombstone the header between these two queries and this method would return a "live" header with a participant list read after the write — an inconsistent, hard-to-reproduce read. Cheap to prevent now (wrap both queries in one `database.transaction(...)` call) versus expensive to diagnose later as a rare production bug report. |

At least one comment (#1) addresses a business-logic/domain edge case of the
kind AI-assisted implementation typically misses because the literal
specification was satisfied even though the underlying product intent was
not fully considered.
