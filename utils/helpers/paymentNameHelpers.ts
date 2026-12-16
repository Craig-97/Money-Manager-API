import type mongoose from 'mongoose';
import type { Types } from 'mongoose';
import { NAME_COLLATION } from '../../constants/payment/nameCollation';

export interface NamedPayment {
  _id: Types.ObjectId;
  budget: Types.ObjectId;
  name: string;
  archivedAt?: Date | null;
  collection: string;
}

export interface PaymentRename {
  payment: NamedPayment;
  to: string;
}

const MAX_NAME = 60;
const keyOf = (name: string) => name.toLocaleLowerCase('en');

// The collections the two kinds of payment are saved in
export const PAYMENT_COLLECTIONS = ['onepayments', 'recurringpayments'];

// A new name for each payment that shares its name with an earlier one in the same budget, one-off
// or recurring, whatever the case: "Gym" becomes "Gym (2)", and the next "Gym (3)". The earliest
// payment keeps its name. A payment that was archived is left alone, as it holds no name.
export const planPaymentRenames = (payments: NamedPayment[]): PaymentRename[] => {
  const inUse = payments
    .filter(payment => !payment.archivedAt)
    .sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const taken = new Set(inUse.map(payment => `${payment.budget}:${keyOf(payment.name)}`));
  const seen = new Set<string>();
  const renames: PaymentRename[] = [];

  for (const payment of inUse) {
    const key = `${payment.budget}:${keyOf(payment.name)}`;
    if (!seen.has(key)) {
      seen.add(key);
      continue;
    }
    for (let number = 2; ; number += 1) {
      const suffix = ` (${number})`;
      const to = `${payment.name.slice(0, MAX_NAME - suffix.length).trimEnd()}${suffix}`;
      const toKey = `${payment.budget}:${keyOf(to)}`;
      if (taken.has(toKey)) continue;
      taken.add(toKey);
      seen.add(toKey);
      renames.push({ payment, to });
      break;
    }
  }
  return renames;
};

// Finds the payments to rename, and renames them when apply is set. Returns what it found.
export const fixDuplicatePaymentNames = async (
  db: mongoose.mongo.Db,
  { apply }: { apply: boolean }
) => {
  const payments: NamedPayment[] = [];
  for (const collection of PAYMENT_COLLECTIONS) {
    const found = await db
      .collection(collection)
      .find({}, { projection: { budget: 1, name: 1, archivedAt: 1 } })
      .toArray();
    payments.push(
      ...found.map(payment => ({ ...(payment as unknown as NamedPayment), collection }))
    );
  }

  const renames = planPaymentRenames(payments);
  if (apply) {
    for (const { payment, to } of renames) {
      await db
        .collection(payment.collection)
        .updateOne({ _id: payment._id }, { $set: { name: to } }, { collation: NAME_COLLATION });
    }
  }
  return { total: payments.length, renames };
};
