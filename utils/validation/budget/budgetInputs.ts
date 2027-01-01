import { z } from 'zod';
import { addDays, fromIsoDay, ukDay } from '../../dates/recurrence';
import { LeftOverOutcome } from '../../../constants/payday/leftOverOutcome';
import { NonWorkingDay } from '../../../constants/payment/nonWorkingDay';
import { accountName, newAccount } from '../account';
import { MAX_PAY_CYCLES } from '../../payday/cycleStarts';
import { boundedList, isoDay, money, objectId, paymentIds } from '../common';
import { newOneOff, newRecurring } from '../payment';
import { paydayInput } from '../payday';
import { paymentOnDate } from './paymentStatusInputs';

// Loose, so fields without rules here (the user, the payment ids) come through parsing untouched

// A budget, with the payments and payday set up alongside it
export const newBudget = z.looseObject({
  bankBalance: money,
  paidIntoName: accountName.nullish(),
  accounts: boundedList(newAccount.extend({ key: z.string().trim().min(1, 'Accounts need a key') }))
    .refine(
      accounts => new Set(accounts.map(account => account.key)).size === accounts.length,
      'Each account needs its own key'
    )
    .nullish(),
  monthlyIncome: money,
  oneOffPayments: boundedList(newOneOff).nullish(),
  recurringPayments: boundedList(newRecurring).nullish(),
  payday: paydayInput.nullish()
});

export const budgetInput = z.looseObject({
  monthlyIncome: money.optional(),
  nonWorkingDay: z.enum(NonWorkingDay).nullish()
});

export const paydayCycle = z.looseObject({
  payday: isoDay,
  paidIntoBalance: money,
  accountBalances: boundedList(z.looseObject({ balance: money })).nullish(),
  leftOver: boundedList(z.looseObject({ outcome: z.enum(LeftOverOutcome) })),
  alreadyPaid: paymentIds.nullish()
});

// Skipping up to `until` is for the rest of a pay cycle, so it's the next payday. With yearly pay
// that's up to a year away, and the app lets it be moved later, up to the payday after: two years,
// with a month to spare.
export const SKIP_UNTIL_MAX_DAYS = 2 * 366 + 31;

export const skipRecurring = z.looseObject({
  recurringPayments: boundedList(paymentOnDate),
  until: isoDay
    .refine(
      until => fromIsoDay(until) <= addDays(ukDay(), SKIP_UNTIL_MAX_DAYS),
      'Payments can only be skipped up to two years ahead'
    )
    .nullish()
});

// A PaidPayment's id is its record's and which of the record's dates it is, as payCycles gives it
const paidPaymentId = z
  .string()
  .regex(/^[0-9a-f]{24}:\d+$/i, 'That is not a valid id')
  .transform(id => id.split(':')[0].toLowerCase());

// Gives back the ids of the records, each once
export const paidCategoryArgs = z.looseObject({
  ids: boundedList(paidPaymentId).transform(ids => [...new Set(ids)])
});

// How many pay cycles to read back
export const payCyclesArgs = z.looseObject({
  limit: z
    .int()
    .min(1, 'Ask for at least one pay cycle')
    .max(MAX_PAY_CYCLES, `Ask for no more than ${MAX_PAY_CYCLES} pay cycles`)
    .nullish()
});

// Paying extra off a debt, on top of its usual payments
export const debtOverpayment = z.looseObject({
  recurringPaymentId: objectId,
  amount: money.positive('Overpayments must be more than £0'),
  balance: money
});

// Taking back an overpayment, by its record
export const undoOverpayment = z.looseObject({ recordId: objectId });
