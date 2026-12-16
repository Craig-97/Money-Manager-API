import { z } from 'zod';
import { LeftOverOutcome } from '../../../constants/payday/leftOverOutcome';
import { NonWorkingDay } from '../../../constants/payment/nonWorkingDay';
import { accountName, newAccount } from '../account';
import { boundedList, isoDay, money, paymentIds } from '../common';
import { newOneOff, newRecurring } from '../payment';
import { paydayInput } from '../payday';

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

export const skipRecurring = paymentIds.extend({ until: isoDay.nullish() });

// Paying extra off a debt, on top of its usual payments
export const debtOverpayment = z.looseObject({
  amount: money.positive('Overpayments must be more than £0')
});
