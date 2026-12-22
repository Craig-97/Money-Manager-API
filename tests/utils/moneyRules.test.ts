import type { PayFrequency, Weekday } from '../../constants/payday';
import type { NonWorkingDay } from '../../constants/payment/nonWorkingDay';
import type { PaymentFrequency } from '../../constants/payment';
import {
  addDays,
  fromIsoDay,
  nextOccurrence,
  occurrence,
  occurrencesBefore,
  toIsoDay
} from '../../utils/dates';
import { accrue, debtDailyInterest, payDebtOn } from '../../utils/interest';
import { goesOutOn, paydaysBetween } from '../../utils/payday';
import { roundPence } from '../../utils/helpers/moneyHelpers';
import rules from '../fixtures/moneyRules.json';

/*
 * The money rules the app also has: when recurring payments fall, how they move off weekends and
 * bank holidays, paydays, and debt interest. The examples are in a file kept identical in both
 * repos (the app has src/test/moneyRules.json), and each repo runs them through its own code, so
 * the two can't drift apart without a test failing.
 */

// This repo's name in an example's "pendingPr": the example waits for that pull request to merge
const THIS_REPO = 'Money-Manager-API';

interface Example {
  name: string;
  pendingPr?: string;
}

interface Debt {
  balance: number;
  apr: number;
  accrued: number;
  accruedTo: string;
}

interface Rules {
  holidays: Record<string, string[]>;
  recurrence: {
    occurrences: (Example & { first: string; frequency: PaymentFrequency; expect: string[] })[];
    next: (Example & {
      first: string;
      frequency: PaymentFrequency;
      last?: string;
      from: string;
      expect: string | null;
    })[];
  };
  nonWorkingDay: (Example & {
    rule: NonWorkingDay;
    holidays: string;
    date: string;
    expect: string;
  })[];
  payday: (Example & {
    rule: {
      frequency: PayFrequency;
      type: 'LAST_DAY' | 'LAST_WEEKDAY' | 'SET_DAY' | 'SET_WEEKDAY';
      dayOfMonth?: number;
      weekday?: Weekday;
      firstPayDate?: string;
      overrides?: { for: string; date: string }[];
      scheduleChange?: { on: string; lastPayday: string };
    };
    holidays: string;
    from: string;
    to: string;
    expect: string[];
  })[];
  pendingInterest: (Example & Debt & { today: string; expect: number })[];
  debtPayments: (Example & {
    debt: Debt;
    amount: number;
    dates: string[];
    expect: { interest: number; reduction: number; balanceAfter: number };
  })[];
  debtOnMovedDate: (Example & {
    schedule: {
      first: string;
      frequency: PaymentFrequency;
      rule: NonWorkingDay;
      holidays: string;
    };
    goesOut: string;
    debt: Debt;
    amount: number;
    expect: { scheduled: string; interest: number; reduction: number; balanceAfter: number };
  })[];
}

const { holidays: HOLIDAY_LISTS, ...examples } = rules as unknown as Rules;
const holidaysNamed = (name: string) => new Set(HOLIDAY_LISTS[name]);

// Runs each example, skipping the ones waiting on a pull request to this repo
const eachExample = <T extends Example>(list: T[], run: (example: T) => void) => {
  for (const example of list) {
    if (example.pendingPr?.startsWith(`${THIS_REPO}#`)) {
      it.skip(`${example.name} (waiting for ${example.pendingPr})`);
    } else {
      it(example.name, () => run(example));
    }
  }
};

const iso = (date: Date | null) => (date ? toIsoDay(date) : null);

describe('the money rules shared with the app', () => {
  describe('the dates a recurring payment falls on', () => {
    eachExample(examples.recurrence.occurrences, ({ first, frequency, expect: dates }) => {
      expect(dates.map((_, k) => iso(occurrence(fromIsoDay(first), frequency, k)))).toEqual(dates);
    });
  });

  describe('the next date a recurring payment falls on', () => {
    eachExample(examples.recurrence.next, ({ first, frequency, last, from, expect: date }) => {
      const schedule = {
        firstPaymentDate: fromIsoDay(first),
        frequency,
        lastPaymentDate: last ? fromIsoDay(last) : null
      };
      expect(iso(nextOccurrence(schedule, fromIsoDay(from)))).toBe(date);
    });
  });

  describe('moving a date off a weekend or bank holiday', () => {
    eachExample(examples.nonWorkingDay, ({ rule, holidays, date, expect: goesOut }) => {
      expect(iso(goesOutOn(fromIsoDay(date), { rule, holidays: holidaysNamed(holidays) }))).toBe(
        goesOut
      );
    });
  });

  describe('paydays', () => {
    eachExample(examples.payday, ({ rule, holidays, from, to, expect: paydays }) => {
      expect(
        paydaysBetween(rule, holidaysNamed(holidays), {
          from: fromIsoDay(from),
          to: fromIsoDay(to)
        })
      ).toEqual(paydays);
    });
  });

  describe('interest built up on a debt', () => {
    eachExample(
      examples.pendingInterest,
      ({ balance, apr, accrued, accruedTo, today, expect: pending }) => {
        const counted = accrue(
          { accrued, accruedTo: fromIsoDay(accruedTo) },
          { daily: debtDailyInterest(balance, apr), to: fromIsoDay(today) }
        );
        expect(roundPence(counted.accrued)).toBe(pending);
      }
    );
  });

  // What the API records for the payments, which is also what the app shows before they're made
  const payDebt = (
    { debt, amount, first }: { debt: Debt; amount: number; first: string },
    dates: Date[]
  ) => {
    const owed = { ...debt, accruedTo: fromIsoDay(debt.accruedTo) };
    const paid = payDebtOn(
      { amount, frequency: 'MONTHLY', firstPaymentDate: fromIsoDay(first), debt: owed },
      dates
    );
    return { interest: paid.interest, reduction: paid.reduction, balanceAfter: paid.balanceAfter };
  };

  describe('paying towards a debt', () => {
    eachExample(examples.debtPayments, ({ debt, amount, dates, expect: result }) => {
      const paid = payDebt({ debt, amount, first: dates[0] }, dates.map(fromIsoDay));
      expect(paid).toEqual(result);
    });
  });

  describe('paying a debt on a date that was moved off a weekend or bank holiday', () => {
    // The API keeps a payment's scheduled date and counts interest to it, wherever the payment
    // goes out, so the scheduled date is the one whose move lands on the day it goes out
    eachExample(examples.debtOnMovedDate, ({ schedule, goesOut, debt, amount, expect: result }) => {
      const move = { rule: schedule.rule, holidays: holidaysNamed(schedule.holidays) };
      const day = fromIsoDay(goesOut);
      const [scheduled] = occurrencesBefore(
        { firstPaymentDate: fromIsoDay(schedule.first), frequency: schedule.frequency },
        addDays(day, -8),
        addDays(day, 8)
      ).filter(date => goesOutOn(date, move).getTime() === day.getTime());

      expect(iso(scheduled)).toBe(result.scheduled);
      const paid = payDebt({ debt, amount, first: schedule.first }, [scheduled]);
      expect({ scheduled: iso(scheduled), ...paid }).toEqual(result);
    });
  });
});
