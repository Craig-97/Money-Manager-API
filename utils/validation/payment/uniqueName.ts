import type { ClientSession, Types } from 'mongoose';
import { NAME_COLLATION } from '../../../constants/payment/nameCollation';
import { OneOffPayment } from '../../../models/payment/OneOffPayment';
import { IN_USE, RecurringPayment } from '../../../models/payment/RecurringPayment';
import { PAYMENT_EXISTS } from '../../errors';

// No two payments in a budget, one-off or recurring, share a name, whatever the case. excludeId is
// the payment being renamed, which can keep its own. The unique indexes on each kind of payment
// are the last word for two at the same moment; this is what gives the usual answer, and the only
// check across the two kinds.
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
    .collation(NAME_COLLATION)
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
    .collation(NAME_COLLATION)
    .session(session);

  if (existingRecurringPayment) {
    throw PAYMENT_EXISTS(name);
  }
};

// The first name that appears twice in a list of payments being added together, as the unique name
// rule sees it
export const firstRepeatedName = (names: string[]) => {
  const seen = new Set<string>();
  for (const name of names) {
    const key = name.toLocaleLowerCase('en');
    if (seen.has(key)) return name;
    seen.add(key);
  }
  return null;
};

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
    const { code, keyPattern } = (error ?? {}) as { code?: number; keyPattern?: object };
    if (code === 11000 && keyPattern && 'name' in keyPattern) throw PAYMENT_EXISTS(payment.name);
    throw error;
  }
};
