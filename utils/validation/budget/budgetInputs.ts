import { z } from 'zod';
import { LeftOverOutcome } from '../../../constants/payday/leftOverOutcome';
import { NonWorkingDay } from '../../../constants/payment/nonWorkingDay';
import { accountName, newAccount } from '../account';
import { isoDay, money, objectId, objectIds } from '../common';
import { newOneOff, newRecurring } from '../payment';
import { paydayInput } from '../payday';

// Loose, so fields without rules here (the user, the payment ids) come through parsing untouched

// A budget, with the payments and payday set up alongside it
export const newBudget = z.looseObject({
  bankBalance: money,
  paidIntoName: accountName.nullish(),
  accounts: z
    .array(newAccount.extend({ key: z.string().trim().min(1, 'Accounts need a key') }))
    .refine(
      accounts => new Set(accounts.map(account => account.key)).size === accounts.length,
      'Each account needs its own key'
    )
    .nullish(),
  monthlyIncome: money,
  oneOffPayments: z.array(newOneOff).nullish(),
  recurringPayments: z.array(newRecurring).nullish(),
  payday: paydayInput.nullish()
});

export const budgetInput = z.looseObject({
  monthlyIncome: money.optional(),
  nonWorkingDay: z.enum(NonWorkingDay).nullish()
});

export const paydayCycle = z.looseObject({
  payday: isoDay,
  paidIntoBalance: money,
  accountBalances: z.array(z.looseObject({ balance: money })).nullish(),
  leftOver: z.array(z.looseObject({ outcome: z.enum(LeftOverOutcome) }))
});

// Marking payments paid or unpaid, and skipping recurring ones, name the payments by id
export const markPaid = z.looseObject({
  recurringPaymentIds: objectIds,
  oneOffPaymentIds: objectIds
});

export const markUnpaid = z.looseObject({
  recurringPaymentIds: objectIds,
  oneOffPaymentIds: objectIds.nullish()
});

export const skipRecurring = z.looseObject({
  recurringPaymentIds: objectIds,
  until: isoDay.nullish()
});

// Paying extra off a debt, on top of its usual payments
export const debtOverpayment = z.looseObject({
  recurringPaymentId: objectId,
  amount: money.positive('Overpayments must be more than £0')
});

// Taking back an overpayment, by its record
export const undoOverpayment = z.looseObject({ recordId: objectId });
