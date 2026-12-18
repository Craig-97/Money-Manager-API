import { z } from 'zod';
import { boundedList, isoDay, objectId } from '../common';

// A payment's or record's id, so one that can't be looked up is a clear error rather than a failed
// query. Kept in one form, so the same id written two ways is still the same one.
const id = objectId.transform(value => value.toLowerCase());

// A recurring payment with the scheduled date being paid or skipped
export const paymentOnDate = z.looseObject({ recurringPaymentId: id, nextDueDate: isoDay });

// Marking payments paid: each recurring one with the date being paid
export const markPaid = z.looseObject({
  recurringPayments: boundedList(paymentOnDate).nullish(),
  oneOffPaymentIds: boundedList(id)
});

// Undoing pays and skips: each recurring one with the record being undone
export const markUnpaid = z.looseObject({
  recurringPayments: boundedList(z.looseObject({ recurringPaymentId: id, recordId: id })),
  oneOffPaymentIds: boundedList(id).nullish()
});
