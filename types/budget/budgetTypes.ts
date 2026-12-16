import type { NonWorkingDay } from '../../constants/payment/nonWorkingDay';
import type { LeftOverOutcome } from '../../constants/payday/leftOverOutcome';
import type { AccountBalanceInput, CreateAccountInput } from '../account/accountTypes';
import type { OneOffPaymentFields } from '../payment/oneOffPaymentTypes';
import type { PaydayInput } from '../payday/paydayTypes';
import type { RecurringPaymentFields } from '../payment/recurringPaymentTypes';

// An account made with the budget; payments set up alongside it name it by key
export interface BudgetAccountInput extends Omit<CreateAccountInput, 'budgetId'> {
  key: string;
}

export interface CreateBudgetInput {
  bankBalance: number;
  paidIntoName?: string | null;
  accounts?: BudgetAccountInput[] | null;
  monthlyIncome: number;
  oneOffPayments?: OneOffPaymentFields[];
  recurringPayments?: RecurringPaymentFields[];
  payday?: PaydayInput;
}

export interface UpdateBudgetInput {
  monthlyIncome?: number;
  nonWorkingDay?: NonWorkingDay;
}

// A recurring payment and the scheduled date being paid, as YYYY-MM-DD
export interface PayRecurringPaymentInput {
  recurringPaymentId: string;
  nextDueDate: string;
}

export interface MarkPaymentsPaidInput {
  budgetId: string;
  // From apps opened before they sent the date being paid
  recurringPaymentIds?: string[] | null;
  recurringPayments?: PayRecurringPaymentInput[] | null;
  oneOffPaymentIds: string[];
}

export interface MarkPaymentsUnpaidInput {
  budgetId: string;
  recurringPaymentIds: string[];
  oneOffPaymentIds?: string[] | null;
}

export interface UndoDebtOverpaymentInput {
  budgetId: string;
  recordId: string;
}

export interface SkipRecurringPaymentsInput {
  budgetId: string;
  recurringPaymentIds: string[];
  until?: string | null;
}

export interface LogDebtOverpaymentInput {
  budgetId: string;
  recurringPaymentId: string;
  amount: number;
}

export interface StartPaydayCycleInput {
  budgetId: string;
  payday: string;
  paidIntoBalance: number;
  accountBalances?: AccountBalanceInput[] | null;
  leftOver: { recurringPaymentId: string; outcome: LeftOverOutcome }[];
  alreadyPaid?: { recurringPaymentIds: string[]; oneOffPaymentIds: string[] } | null;
}
