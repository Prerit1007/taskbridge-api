import { toUtcIsoString, type Clock } from "../domain/clock";
import {
  ExpenseNotFoundError,
  IdempotencyKeyReusedError,
  IdempotencyKeyTombstonedError,
} from "../domain/errors";
import {
  buildExpense,
  isSameExpenseRequest,
  isTombstoned,
  parseExpenseId,
  parseExpenseIdempotencyKey,
  type CreateExpenseCommand,
  type Expense,
} from "../domain/expense";
import type { IdGenerator } from "../domain/id";
import { parseUserId } from "../domain/identifiers";
import type { Logger } from "../domain/logger";
import {
  assertCanActOnUser,
  requireValidActor,
  type RequestContext,
} from "../domain/requestContext";
import type { ExpenseRepository } from "../repositories/expenseRepository";
import type { ExpenseBalanceCalculation, ExpenseBalanceService } from "./expenseBalanceService";

export interface CreateExpenseResult {
  readonly expense: Expense;
  readonly balances: ExpenseBalanceCalculation;
  /**
   * `true` when this was a retry of an already-processed request. The
   * boundary answers `200` with the original result rather than `201`.
   */
  readonly replayed: boolean;
}

export interface ExpenseServiceDependencies {
  readonly repository: ExpenseRepository;
  readonly balances: ExpenseBalanceService;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly logger: Logger;
}

/**
 * Business rules for shared expenses.
 *
 * Holds the invariants the HTTP layer must not: identifier validation,
 * object-level authorization, server-generated identifiers and timestamps,
 * idempotent creates, and audit-preserving reads. Contains no SQL and imports
 * no database driver.
 */
export class ExpenseService {
  private readonly repository: ExpenseRepository;
  private readonly balances: ExpenseBalanceService;
  private readonly clock: Clock;
  private readonly ids: IdGenerator;
  private readonly logger: Logger;

  constructor(dependencies: ExpenseServiceDependencies) {
    this.repository = dependencies.repository;
    this.balances = dependencies.balances;
    this.clock = dependencies.clock;
    this.ids = dependencies.ids;
    this.logger = dependencies.logger;
  }

  /**
   * Posts a new shared expense.
   *
   * `command` must already have been parsed by `parseCreateExpenseCommand`.
   * `idempotencyKey` is the caller's `Idempotency-Key` header: retrying with
   * the same key returns the original expense, and reusing it for a different
   * payload is refused rather than resolved in either direction.
   */
  async create(
    context: RequestContext,
    command: CreateExpenseCommand,
    idempotencyKey: unknown,
  ): Promise<CreateExpenseResult> {
    // Parse both identities before authorizing. Comparing unvalidated strings
    // would let a malformed payer id past the check and into a UUID column as
    // a 500.
    const actor = requireValidActor(context.actor);
    const payerId = parseUserId(command.payerId);
    assertCanActOnUser(actor, payerId);

    const key = parseExpenseIdempotencyKey(idempotencyKey);
    const logger = this.contextLogger(context);

    const candidate = buildExpense({
      id: this.ids.next(),
      command,
      idempotencyKey: key,
      createdAt: toUtcIsoString(this.clock.now()),
    });

    const { expense, created } = await this.repository.insertWithParticipantsIfAbsent(candidate);

    if (created) {
      // `info` because a posted expense is an auditable business event.
      // `description` is free text and may carry customer data, so it is omitted.
      logger.info(
        {
          expenseId: expense.id,
          payerId: expense.payerId,
          amountMinor: expense.amountMinor,
          currency: expense.currency,
          participantCount: expense.participants.length,
        },
        "expense posted",
      );
      return { expense, balances: this.calculateBalances(expense), replayed: false };
    }

    // Checked before the payload comparison: a tombstoned entry cannot be
    // replayed whether or not the payload matches, and it is the more
    // fundamental state.
    if (isTombstoned(expense)) {
      logger.warn(
        { expenseId: expense.id, payerId: expense.payerId },
        "idempotency key resolves to a tombstoned expense",
      );
      throw new IdempotencyKeyTombstonedError(
        "this idempotency key belongs to an expense that has been deleted",
      );
    }

    if (!isSameExpenseRequest(expense, command)) {
      logger.warn(
        { expenseId: expense.id, payerId: expense.payerId },
        "idempotency key reused with a different payload",
      );
      throw new IdempotencyKeyReusedError(
        "this idempotency key was already used for a different expense",
      );
    }

    logger.info({ expenseId: expense.id, payerId: expense.payerId }, "expense create replayed");
    return { expense, balances: this.calculateBalances(expense), replayed: true };
  }

  /**
   * The calculated balances for one of a user's expenses.
   *
   * `userId` scopes the lookup to expenses that user paid for: an expense
   * that exists but was paid by someone else is reported the same way as one
   * that does not exist at all, so this endpoint cannot be used to probe
   * which expense ids belong to other users.
   */
  async getBalances(
    context: RequestContext,
    userId: unknown,
    expenseId: unknown,
  ): Promise<ExpenseBalanceCalculation> {
    const actor = requireValidActor(context.actor);
    const targetUserId = parseUserId(userId);
    assertCanActOnUser(actor, targetUserId);

    const id = parseExpenseId(expenseId);
    const expense = await this.repository.findById(id);

    if (expense === null || expense.payerId !== targetUserId || isTombstoned(expense)) {
      throw new ExpenseNotFoundError("no active expense was found for this user with this id");
    }

    return this.calculateBalances(expense);
  }

  private calculateBalances(expense: Expense): ExpenseBalanceCalculation {
    return this.balances.calculate({
      payerId: expense.payerId,
      amountMinor: expense.amountMinor,
      currency: expense.currency,
      participantIds: expense.participants.map((participant) => participant.userId),
    });
  }

  private contextLogger(context: RequestContext): Logger {
    return this.logger.child({ correlationId: context.correlationId });
  }
}
