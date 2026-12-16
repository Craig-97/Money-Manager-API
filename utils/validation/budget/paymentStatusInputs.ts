import { isValidObjectId } from 'mongoose';
import { z } from 'zod';
import { isoDay } from '../common';

// A payment's id, so one that can't be looked up is a clear error rather than a failed query
const paymentId = z.string().refine(isValidObjectId, 'Payments must be given by their id');

// Marking payments paid: each recurring one with the date being paid, or by id alone from an app
// opened before it sent the date
export const markPaid = z.looseObject({
  recurringPaymentIds: z.array(paymentId).nullish(),
  recurringPayments: z
    .array(z.looseObject({ recurringPaymentId: paymentId, nextDueDate: isoDay }))
    .nullish(),
  oneOffPaymentIds: z.array(paymentId)
});

export const markUnpaid = z.looseObject({
  recurringPaymentIds: z.array(paymentId),
  oneOffPaymentIds: z.array(paymentId).nullish()
});
