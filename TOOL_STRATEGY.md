# Tool Strategy & Reflection

Based only on what actually happened in this Claude Code session, applied to
the TaskBridge API repository.

## 1. Feature Usage Log

| # | Where Used in the Case Study | Specific Claude Code Feature | Why This Feature Instead of Another | What Actually Happened / Result |
|---|---|---|---|---|
| 1 | Initial repo inspection ("Inspect this repository and identify the existing architecture...") | `Read` tool (parallel, multiple files: `transaction.ts`, `transactionService.ts`, `pool.test.ts`, `authenticate.test.ts`, `fakes.ts`, `identifiers.ts`) | Read-only investigation with an explicit "do not modify any files" constraint — a passive inspection tool was correct; `Edit`/`Write` were inapplicable, and a sub-agent would have hidden the evidence trail needed for a grounded plan. | Produced an architecture summary (layering, Zod validation, raw `pg`, Pino, `Authenticator` port) and a concise implementation plan, with no files touched. |
| 2 | Building the Shared Expense Model | `Write` tool | `Write` is for new files; `src/domain/expense.ts` and its test file did not exist yet, so `Edit` (which requires an existing file to diff against) didn't apply. | Created `src/domain/expense.ts` and `tests/domain/expense.test.ts`; verified with `npm run typecheck` and a scoped `vitest run` (58 tests passed). |
| 3 | Refactoring the domain model while building the Balance Calculation Service | `Edit` tool | Targeted extraction (`netBalancesForShares` pulled out of `netBalances`) inside an already-existing file — `Edit`'s old-string/new-string replacement preserves the rest of the file exactly, which a full `Write` overwrite could not guarantee as safely. | `src/domain/expense.ts` was refactored without disturbing unrelated code; `npm run typecheck` and existing domain tests still passed afterward. |
| 4 | Verifying each implementation step (Shared Expense Model, Balance Calculation Service, API layer) | Terminal / interactive shell (`PowerShell` tool running `npm run typecheck`, `npx vitest run <file>`, `npm test`, `npm run build`, `npm run test:coverage`) | Compilation and test results are objective, machine-verifiable facts — no other feature can execute code or report pass/fail counts. | Each step was checked before being reported done: after the API layer work, `npm test` reported 530 passed / 9 skipped and `npm run test:coverage` reported 100% statements/branches/functions/lines. |
| 5 | Reviewing many existing files before implementing the API layer (`transactionRepository.ts`, `routes/transactions.ts`, `pool.ts`, `postgresErrors.ts`, migrations, `index.ts`) | `Read` tool, multiple files fetched in parallel in a single turn | Several unrelated files needed inspection with no dependency between the reads — parallel `Read` calls in one message were more efficient than a sub-agent (unnecessary indirection for known file paths) or sequential single reads. | Gathered enough convention detail (advisory-lock pattern, SQLSTATE-to-domain-error mapping, migration structure) to write `expenseRepository.ts`, `expenseService.ts`, `routes/expenses.ts`, and `migrations/003_expense_splitting.sql` consistent with existing patterns on the first pass. |
| 6 | Wiring the new expense feature into the app and fixing the resulting compile break | `Edit` tool, guided by IDE diagnostics surfaced automatically after each edit | After editing `src/app.ts`/`src/index.ts` to add `expenseService`, the hook-supplied `ide_diagnostics` immediately flagged unused-import and missing-property errors; `Edit` let the fix in `tests/routes/transactions.test.ts` be scoped to exactly the two broken `createApp(...)` call sites. | `AppDependencies` now requires `expenseService`; the diagnostic-driven fix to `transactions.test.ts` restored a clean `npm run typecheck`, confirmed immediately after. |
| 7 | Producing the PR description and Prompt Engineering Documentation table | `Read` (re-verify file existence) + `Grep` (`it(`/`describe(` counts) + terminal (`npm test`, `npm run test:coverage`) — no `Edit`/`Write` | The request explicitly said "Do not modify source code or project files," so evidence-gathering had to use only read-only tools; `Grep` was the right choice for counting test-block occurrences across files, which reading each file in full would have made error-prone and token-costly. | Confirmed 530 passed/9 skipped overall, 157 expense-specific tests across 5 files, and 100% coverage, before those exact numbers were used in the PR write-up. |

**Distinct features demonstrated:** `Read`, `Write`, `Edit`, terminal/`PowerShell` execution, and `Grep` — 5 distinct features, exceeding the minimum of 4.

## 2. Scenario Responses

*(Hypothetical/general answers to the assessment's scenarios — not claims
about what happened in this session.)*

**1. Understanding a complex 500-line function in an unfamiliar codebase
before modifying it.**
Most appropriate feature: **`Explore` sub-agent** (or `Read`/`Grep` directly
for a narrower question). A 500-line function in an unfamiliar codebase
usually requires tracing callers, related types, and surrounding context
across multiple files — an open-ended search task the `Explore` agent is
built for, keeping that exploratory noise out of the main context window.

**2. Refactoring 10 files to use a new logging library without breaking
anything.**
Most appropriate feature: **`Edit` tool across files, verified by the
terminal/test runner after each change**. `Edit` is correct because this is a
mechanical, targeted replacement pattern in existing files, not new file
creation, and running the test suite after each file (or batch) catches
breakage immediately rather than at the end.

**3. Quickly checking if a regex pattern handles edge cases correctly.**
Most appropriate feature: **Interactive terminal (e.g. `node -e`)**. This is
a fast, self-contained, verifiable question with a deterministic right
answer — running the pattern against edge-case strings in the terminal gives
an immediate, objective result, with no file to inspect or change.

**4. Automated code quality checks running in a CI/CD pipeline with no human
interaction.**
Most appropriate feature: **A headless/non-interactive Claude Code
invocation in CI, governed by `CLAUDE.md`**. CI needs a deterministic,
unattended run, so the feature must not require prompts or approvals;
`CLAUDE.md` ensures the checks apply the team's actual standards rather than
generic defaults.

**5. Reviewing a teammate's AI-generated authentication module for security
vulnerabilities.**
Most appropriate feature: **`code-reviewer` sub-agent**, possibly with an
adversarial second pass. Security review benefits from a fresh, independent
read focused on vulnerability classes rather than the general-purpose flow
used to write the code, avoiding the reviewer inheriting the author's blind
spots.

**6. Team needs Claude Code to consistently follow project-specific
conventions across all developers and all sessions.**
Most appropriate feature: **`CLAUDE.md`**. It's the mechanism checked into
the repository and loaded into every session automatically regardless of
developer — a per-session instruction would not persist or propagate across
the team. This session is direct evidence: `CLAUDE.md`'s fixed-stack and
layering rules are why the Expense Splitting feature mirrors the transaction
ledger's conventions instead of introducing new ones.

**7. A session running 45 minutes with suggestions becoming less
accurate/relevant.**
Most appropriate feature: **`/compact`** (or `/clear` if the remaining work
is unrelated to what's already done). `/compact` summarizes and trims
accumulated context so the model isn't reasoning over an overloaded window,
directly addressing degraded relevance from context bloat. This session
actually used `/compact` once, for this exact reason.

**8. Automatically running the test suite every time Claude Code writes a
file.**
Most appropriate feature: **A hook** (e.g. a `PostToolUse` hook on
`Write`/`Edit`). Hooks are the deterministic mechanism for "always do X after
Y tool runs" — a hook fires every time regardless of whether the model
chooses to run tests on its own.

## 3. Limitations Encountered

| # | What I Prompted | What Claude Code Specifically Produced | How the Problem Was Detected | How It Was Fixed | What I'd Prompt Differently Next Time |
|---|---|---|---|---|---|
| 1 | "Now implement the API layer for the Expense Splitting feature..." — specifically the requirement to add focused route/API tests, including a test for an admin viewing another user's expense balances | A test (`tests/routes/expenses.test.ts`, `"lets an admin view another user's expense balances"`) that called the shared `build()` helper a second time mid-test to switch the authenticator to an admin actor. `build()` unconditionally constructs a **new** `FakeExpenseRepository`, so the expense created in the first half of the test was discarded before the admin's `GET` request ran. | Running `npx vitest run tests/routes/expenses.test.ts` produced a failing assertion (`expected 404 to be 200`), since the "admin" request could no longer find an expense that had just been silently wiped out. | Rewrote the test to construct two separate `Express` app instances (one authenticated as the payer, one as admin) that share a single `ExpenseService`/`FakeExpenseRepository` instance, so both requests hit the same backing data instead of each `build()` call resetting it. | State explicitly in the prompt that any test needing two different authenticated identities against the *same* data must share one repository instance across two app instances, rather than relying on a rebuild-the-app helper designed for single-identity tests. |
| 2 | Same API-layer prompt, specifically the "multiple participants" balance test added later when asked to add 6+ comprehensive tests | A test asserting balances for a 5-participant split, where the payer id was initially drawn from the same `ID_POOL` slice used for the participants — unintentionally making the payer also a participant and collapsing the expected balance-entry count. | Not caught by a failing test run; caught on self-review of the test's own logic before running it (recognized that the payer id overlapped with `ID_POOL.slice(0, 5)`). | Changed the payer to `USER_A` (a fixed constant known to be disjoint from `ID_POOL`), so the test's "payer is not a participant" assumption actually held. | Prompt with the specific disjointness constraint spelled out ("use a payer id guaranteed not to appear in the participant list") rather than assuming any two arbitrary constants from `fakes.ts` are automatically distinct. |
| 3 | "Now implement the API layer for the Expense Splitting feature..." — the requirement "Reuse existing... error-handling conventions" | The first version of the expense idempotency-tombstone flow reused the existing `IdempotencyKeyTombstonedError`, whose client-facing message in `src/http/errorMapping.ts` was hardcoded as "This Idempotency-Key belongs to a deleted **transaction**" — accurate for the transaction ledger but incorrect once the same error code was reused for expenses. | Not caught by any automated test (no test asserted the literal wording of that message, so `npm test` stayed green). Caught by manual inspection of `errorMapping.ts` while cross-checking "reuse existing conventions" against the new resource type. | Edited the static message in `src/http/errorMapping.ts` from "deleted transaction" to "deleted resource," a resource-agnostic wording that stays correct for both transactions and expenses. | Prompt for resource-agnostic wording explicitly whenever an existing error code/message is being reused by a second resource type, and add a test asserting the exact client-facing message so a similarly incorrect reuse would fail CI instead of requiring manual inspection. |
