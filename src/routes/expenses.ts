import { Router } from "express";
import { ValidationError } from "../domain/errors";
import { parseCreateExpenseCommand, type Expense } from "../domain/expense";
import { parseUserId } from "../domain/identifiers";
import { requireRequestContext } from "../middleware/requestState";
import type { ExpenseBalanceCalculation } from "../services/expenseBalanceService";
import type { ExpenseService } from "../services/expenseService";

export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

interface ExpenseParticipantResponse {
  readonly userId: string;
  readonly shareMinor: number;
}

/**
 * Client-facing view of an expense.
 *
 * `idempotencyKey`, `deletedAt` and `deletedBy` are deliberately omitted: the
 * first is another client's chosen reference and the last is an internal
 * staff principal, and CLAUDE.md §2 forbids returning internal identifiers.
 */
interface ExpenseResponse {
  readonly id: string;
  readonly payerId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly description: string | null;
  readonly participants: readonly ExpenseParticipantResponse[];
  readonly createdAt: string;
}

interface ParticipantBalanceResponse {
  readonly userId: string;
  readonly shareMinor: number;
  readonly netBalanceMinor: number;
}

interface BalancesResponse {
  readonly payerId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly balances: readonly ParticipantBalanceResponse[];
}

function toExpenseResponse(expense: Expense): ExpenseResponse {
  return {
    id: expense.id,
    payerId: expense.payerId,
    amountMinor: expense.amountMinor,
    currency: expense.currency,
    description: expense.description,
    participants: expense.participants.map((participant) => ({
      userId: participant.userId,
      shareMinor: participant.shareMinor,
    })),
    createdAt: expense.createdAt,
  };
}

function toBalancesResponse(calculation: ExpenseBalanceCalculation): BalancesResponse {
  return {
    payerId: calculation.payerId,
    amountMinor: calculation.amountMinor,
    currency: calculation.currency,
    balances: calculation.balances.map((balance) => ({
      userId: balance.userId,
      shareMinor: balance.shareMinor,
      netBalanceMinor: balance.netBalanceMinor,
    })),
  };
}

/**
 * HTTP boundary for shared expenses.
 *
 * Handlers stay thin: parse the path and body, call exactly one service
 * method, serialize. Every rejection is thrown, and Express 5 forwards it to
 * the centralized error handler in `app.ts` — no handler formats its own error.
 */
export function createExpensesRouter(service: ExpenseService): Router {
  const router = Router();

  router.post("/users/:userId/expenses", async (req, res) => {
    const context = requireRequestContext(req);
    const userId = parseUserId(req.params.userId);
    const command = parseCreateExpenseCommand(req.body);

    // The path identifies the payer; a body that disagrees is ambiguous
    // rather than authoritative, so it is rejected instead of silently
    // preferred.
    if (command.payerId !== userId) {
      throw new ValidationError("body payerId does not match the path userId", ["payerId"]);
    }

    const result = await service.create(context, command, req.get(IDEMPOTENCY_KEY_HEADER));

    res
      .status(result.replayed ? 200 : 201)
      .location(`/api/users/${userId}/expenses/${result.expense.id}`)
      .json({
        expense: toExpenseResponse(result.expense),
        balances: toBalancesResponse(result.balances),
      });
    return;
  });

  router.get("/users/:userId/expenses/:expenseId/balances", async (req, res) => {
    const context = requireRequestContext(req);
    const userId = parseUserId(req.params.userId);

    const balances = await service.getBalances(context, userId, req.params.expenseId);

    res.json(toBalancesResponse(balances));
    return;
  });

  return router;
}
