import { isObjectIdOrHexString } from 'mongoose';
import { z } from 'zod';
import { boundedList, isoDay } from '../common';

// A payment's id, so one that can't be looked up is a clear error rather than a failed query. Kept
// in one form, so the same id written two ways is still the same payment.
const paymentId = z
  .string()
  .refine(isObjectIdOrHexString, 'Payments must be given by their id')
  .transform(id => id.toLowerCase());

// Marking payments paid: each recurring one with the date being paid, or by id alone from an app
// opened before it sent the date
export const markPaid = z.looseObject({
  recurringPaymentIds: boundedList(paymentId).nullish(),
  recurringPayments: z
    .array(z.looseObject({ recurringPaymentId: paymentId, nextDueDate: isoDay }))
    .nullish(),
  oneOffPaymentIds: boundedList(paymentId)
});

export const markUnpaid = z.looseObject({
  recurringPaymentIds: boundedList(paymentId),
  oneOffPaymentIds: boundedList(paymentId).nullish()
});
