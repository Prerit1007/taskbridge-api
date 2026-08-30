import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/domain/errors";
import { parseCreateExpenseCommand, type CreateExpenseCommand } from "../../src/domain/expense";
import { ExpenseBalanceService } from "../../src/services/expenseBalanceService";
import { ID_POOL, USER_A, USER_B } from "../support/fakes";

const USER_C = ID_POOL[0] as string;

const service = new ExpenseBalanceService();

function commandFor(overrides: Partial<CreateExpenseCommand> = {}): CreateExpenseCommand {
  return {
    ...parseCreateExpenseCommand({
      payerId: USER_A,
      amountMinor: 10_000,
      currency: "GBP",
      description: "Dinner at Dishoom",
      participantIds: [USER_A, USER_B],
    }),
    ...overrides,
  };
}

function totalOf(balances: readonly { readonly netBalanceMinor: number }[]): number {
  return balances.reduce((total, balance) => total + balance.netBalanceMinor, 0);
}

describe("ExpenseBalanceService.calculate", () => {
  it("echoes the amount, currency and payer unchanged", () => {
    const result = service.calculate(commandFor());

    expect(result.payerId).toBe(USER_A);
    expect(result.amountMinor).toBe(10_000);
    expect(result.currency).toBe("GBP");
  });

  it("splits an evenly divisible amount equally", () => {
    const result = service.calculate(commandFor());

    expect(result.balances).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: USER_A, shareMinor: 5_000 }),
        expect.objectContaining({ userId: USER_B, shareMinor: 5_000 }),
      ]),
    );
  });

  it("is deterministic: the same command always yields the same result", () => {
    const command = commandFor();
    expect(service.calculate(command)).toEqual(service.calculate(command));
  });

  describe("net balances relative to the payer", () => {
    it("credits the payer with what they paid minus their own share", () => {
      const result = service.calculate(commandFor());
      const payerBalance = result.balances.find((balance) => balance.userId === USER_A);

      expect(payerBalance).toEqual({ userId: USER_A, shareMinor: 5_000, netBalanceMinor: 5_000 });
    });

    it("debits a non-payer participant their full share", () => {
      const result = service.calculate(commandFor());
      const participantBalance = result.balances.find((balance) => balance.userId === USER_B);

      expect(participantBalance).toEqual({
        userId: USER_B,
        shareMinor: 5_000,
        netBalanceMinor: -5_000,
      });
    });

    it("credits the full amount when the payer is not among the participants", () => {
      const result = service.calculate(
        commandFor({ payerId: USER_C, participantIds: [USER_A, USER_B] }),
      );
      const payerBalance = result.balances.find((balance) => balance.userId === USER_C);

      expect(payerBalance).toEqual({ userId: USER_C, shareMinor: 0, netBalanceMinor: 10_000 });
    });

    it("collapses the payer and a participant into one entry when they are the same person", () => {
      const result = service.calculate(commandFor());
      const payerEntries = result.balances.filter((balance) => balance.userId === USER_A);

      expect(payerEntries).toHaveLength(1);
    });
  });

  describe("conservation of the total", () => {
    it("nets every balance to exactly zero when the amount divides evenly", () => {
      const result = service.calculate(commandFor());
      expect(totalOf(result.balances)).toBe(0);
    });

    it("nets every balance to exactly zero when the amount does not divide evenly", () => {
      const result = service.calculate(
        commandFor({ amountMinor: 1_001, participantIds: [USER_A, USER_B, USER_C] }),
      );
      expect(totalOf(result.balances)).toBe(0);
    });

    it("distributes an uneven remainder as whole minor units, never fractional shares", () => {
      const result = service.calculate(
        commandFor({ amountMinor: 1_001, participantIds: [USER_A, USER_B, USER_C] }),
      );

      for (const balance of result.balances) {
        expect(Number.isInteger(balance.shareMinor)).toBe(true);
        expect(Number.isInteger(balance.netBalanceMinor)).toBe(true);
      }

      const shareTotal = result.balances.reduce((total, balance) => total + balance.shareMinor, 0);
      expect(shareTotal).toBe(1_001);
    });

    it("conserves the total across a wide range of amounts and participant counts", () => {
      for (let amountMinor = 1; amountMinor <= 25; amountMinor += 1) {
        for (let count = 2; count <= 6; count += 1) {
          const participantIds = ID_POOL.slice(0, count);
          const result = service.calculate(
            commandFor({ amountMinor, currency: "JPY", participantIds }),
          );
          expect(totalOf(result.balances)).toBe(0);

          const shareTotal = result.balances.reduce(
            (total, balance) => total + balance.shareMinor,
            0,
          );
          expect(shareTotal).toBe(amountMinor);
        }
      }
    });

    it("never gives two participants shares more than one minor unit apart", () => {
      const result = service.calculate(
        commandFor({ amountMinor: 100, participantIds: [USER_A, USER_B, USER_C] }),
      );
      const shares = result.balances.map((balance) => balance.shareMinor);

      expect(Math.max(...shares) - Math.min(...shares)).toBeLessThanOrEqual(1);
    });
  });

  describe("feature requirements coverage", () => {
    it("1. splits an equal two-person expense exactly in half", () => {
      const result = service.calculate(commandFor({ amountMinor: 20_000 }));

      expect(result.balances).toEqual([
        { userId: USER_A, shareMinor: 10_000, netBalanceMinor: 10_000 },
        { userId: USER_B, shareMinor: 10_000, netBalanceMinor: -10_000 },
      ]);
    });

    it("2. handles an uneven split by distributing the remainder as whole minor units", () => {
      // 100 / 3 = 33.33..., so one participant must absorb the extra penny.
      const result = service.calculate(
        commandFor({ amountMinor: 100, participantIds: [USER_A, USER_B, USER_C] }),
      );

      expect(result.balances.map((balance) => balance.shareMinor)).toEqual([34, 33, 33]);
      expect(result.balances.every((balance) => Number.isInteger(balance.shareMinor))).toBe(true);
      expect(result.balances.reduce((total, balance) => total + balance.shareMinor, 0)).toBe(100);
    });

    it("3. computes the payer's net balance as what they paid minus their own share", () => {
      const result = service.calculate(
        commandFor({ amountMinor: 9_000, participantIds: [USER_A, USER_B, USER_C] }),
      );
      const payerBalance = result.balances.find((balance) => balance.userId === USER_A);

      // Paid 9,000, owes a 3,000 share of it themselves: net +6,000.
      expect(payerBalance).toEqual({ userId: USER_A, shareMinor: 3_000, netBalanceMinor: 6_000 });
    });

    it("4. divides correctly across more than two participants and conserves the total", () => {
      // USER_A pays but is not one of the five participants splitting the cost.
      const participantIds = ID_POOL.slice(0, 5);
      const result = service.calculate(
        commandFor({ payerId: USER_A, amountMinor: 500, participantIds }),
      );

      expect(result.balances).toHaveLength(participantIds.length + 1); // + the outside payer
      const payerBalance = result.balances.find((balance) => balance.userId === USER_A);
      expect(payerBalance?.netBalanceMinor).toBe(500);
      expect(totalOf(result.balances)).toBe(0);

      for (const participantId of participantIds) {
        const balance = result.balances.find((balance) => balance.userId === participantId);
        expect(balance?.shareMinor).toBe(100);
        expect(balance?.netBalanceMinor).toBe(-100);
      }
    });

    it("5. rejects invalid input before any calculation is attempted", () => {
      expect(() =>
        parseCreateExpenseCommand({
          payerId: USER_A,
          amountMinor: -5_000, // negative amount is invalid
          currency: "GBP",
          participantIds: [USER_A, USER_B],
        }),
      ).toThrowError(ValidationError);
    });
  });
});
