import type { ClientSession, Types } from 'mongoose';
import { CASE_INSENSITIVE_COLLATION } from '../../../constants/caseInsensitiveCollation';
import { IN_USE, RecurringPayment } from '../../../models/payment/RecurringPayment';
import { isDuplicateKey } from '../../helpers/duplicateKey';
import { PAYMENT_EXISTS } from '../../errors';

// No two recurring payments in a budget share a name, whatever the case. One-offs can: the same
// shop is paid more than once. excludeId is the payment being renamed, which can keep its own. The
// unique index backs this up, but this is what gives the usual answer, so it runs in a transaction
// that holds the budget (holdBudget).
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
  // A deleted one that was kept for its history doesn't count, so its name can be used again
  const existingPayment = await RecurringPayment.findOne({
    name,
    budget: budgetId,
    ...IN_USE,
    _id: { $ne: excludeId }
  })
    .collation(CASE_INSENSITIVE_COLLATION)
    .session(session);

  if (existingPayment) {
    throw PAYMENT_EXISTS(name);
  }
};

// Compares names as the unique index does (CASE_INSENSITIVE_COLLATION), so however a name is typed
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
