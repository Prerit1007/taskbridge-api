import { money, type CurrencyCode } from "../domain/currency";
import { netBalancesForShares, splitEqually } from "../domain/expense";

/**
 * The fields a balance calculation needs. `CreateExpenseCommand` satisfies
 * this, but so does a persisted `Expense` (via its `payerId`/`amountMinor`/
 * `currency` and the user ids of its `participants`) — the calculation does
 * not care whether the split has been written to storage yet.
 */
export interface ExpenseBalanceInput {
  readonly payerId: string;
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
  readonly participantIds: readonly string[];
}

/**
 * One participant's position for a single expense calculation.
 *
 * `netBalanceMinor` is signed and relative to the payer: positive means this
 * participant is owed money overall, negative means they owe it. The payer
 * appears here too — with a positive balance unless they are also a
 * participant, in which case their own share reduces it.
 */
export interface ParticipantBalance {
  readonly userId: string;
  /** This participant's equal share of the total. Zero if they are the payer and not a participant. */
  readonly shareMinor: number;
  readonly netBalanceMinor: number;
}

export interface ExpenseBalanceCalculation {
  readonly payerId: string;
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
  /** One entry per user touched by the expense; sums to exactly zero. */
  readonly balances: readonly ParticipantBalance[];
}

/**
 * Computes how an expense's cost divides across its participants, and what
 * each of them owes or is owed relative to the payer.
 *
 * Pure and deterministic: the same input always produces the same result,
 * with no repository, clock, id generator, or other side effect involved.
 * Takes `ExpenseBalanceInput` rather than a stored `Expense` so it works both
 * ahead of persistence (previewing a split before an expense is created) and
 * after (recomputing balances for an already-stored one).
 */
export class ExpenseBalanceService {
  calculate(command: ExpenseBalanceInput): ExpenseBalanceCalculation {
    const shares = splitEqually(
      money(command.amountMinor, command.currency),
      command.participantIds,
    );
    const shareByUser = new Map(shares.map((share) => [share.userId, share.shareMinor]));

    // Built from the same shares, so the total is conserved exactly even when
    // it does not divide evenly: whatever `splitEqually` distributed is the
    // only thing debited here.
    const netBalances = netBalancesForShares(command.payerId, command.amountMinor, shares);

    const balances: readonly ParticipantBalance[] = netBalances.map((balance) => ({
      userId: balance.userId,
      shareMinor: shareByUser.get(balance.userId) ?? 0,
      netBalanceMinor: balance.balanceMinor,
    }));

    return {
      payerId: command.payerId,
      amountMinor: command.amountMinor,
      currency: command.currency,
      balances,
    };
  }
}
