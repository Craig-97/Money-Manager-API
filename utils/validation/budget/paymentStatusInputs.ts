import { z } from 'zod';
import { boundedList, isoDay, objectId } from '../common';

// A payment's id, so one that can't be looked up is a clear error rather than a failed query. Kept
// in one form, so the same id written two ways is still the same payment.
const paymentId = objectId.transform(id => id.toLowerCase());

// Marking payments paid: each recurring one with the date being paid
export const markPaid = z.looseObject({
  recurringPayments: boundedList(
    z.looseObject({ recurringPaymentId: paymentId, nextDueDate: isoDay })
  ).nullish(),
  oneOffPaymentIds: boundedList(paymentId)
});

export const markUnpaid = z.looseObject({
  recurringPaymentIds: boundedList(paymentId),
  oneOffPaymentIds: boundedList(paymentId).nullish()
});
