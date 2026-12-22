import type { ClientSession, Types } from 'mongoose';
import { CASE_INSENSITIVE_COLLATION } from '../../../constants/caseInsensitiveCollation';
import { OneOffPayment } from '../../../models/payment/OneOffPayment';
import { IN_USE, RecurringPayment } from '../../../models/payment/RecurringPayment';
import { isDuplicateKey } from '../../helpers/duplicateKey';
import { PAYMENT_EXISTS } from '../../errors';

// No two payments in a budget, one-off or recurring, share a name, whatever the case. excludeId is
// the payment being renamed, which can keep its own. The unique indexes on each kind of payment
// back this up, but this is what gives the usual answer, and the only check across the two kinds,
// so it runs in a transaction that holds the budget (holdBudget).
export const validateUniqueName = async (
  name: string,
  {
    budgetId,
    session = null,
    excludeId = null
  }: {
    budgetId: Types.ObjectId | string;
    session?: ClientSession | null;
    excludeId?: Types.ObjectId | string | null;
  }
) => {
  // Check for existing payment with same name
  const existingPayment = await OneOffPayment.findOne({
    name,
    budget: budgetId,
    _id: { $ne: excludeId }
  })
    .collation(CASE_INSENSITIVE_COLLATION)
    .session(session);

  if (existingPayment) {
    throw PAYMENT_EXISTS(name);
  }

  // Check for existing recurring payment with same name. A deleted one that was kept for its
  // history doesn't count, so its name can be used again.
  const existingRecurringPayment = await RecurringPayment.findOne({
    name,
    budget: budgetId,
    ...IN_USE,
    _id: { $ne: excludeId }
  })
    .collation(CASE_INSENSITIVE_COLLATION)
    .session(session);

  if (existingRecurringPayment) {
    throw PAYMENT_EXISTS(name);
  }
};

// Compares names as the unique indexes do (CASE_INSENSITIVE_COLLATION), so however a name is typed
// it's caught here, before the database refuses it
const { compare } = new Intl.Collator('en', { sensitivity: 'accent' });

export const isSameName = (a: string, b: string) => compare(a, b) === 0;

// A name that appears twice in a list being added together, if there is one
export const firstRepeatedName = (names: string[]) =>
  [...names].sort(compare).find((name, i, sorted) => i > 0 && isSameName(name, sorted[i - 1])) ??
  null;

// Saves a payment, answering a clash with another payment's name as the check above does. That is
// what two requests for one name at the same moment come to: both pass the check, and the unique
// index stops the second.
export const saveWithUniqueName = async <T>(
  payment: { name: string; save: (options: { session: ClientSession | null }) => Promise<T> },
  session: ClientSession | null = null
) => {
  try {
    return await payment.save({ session });
  } catch (error) {
    if (isDuplicateKey(error, 'name')) throw PAYMENT_EXISTS(payment.name);
    throw error;
  }
};
