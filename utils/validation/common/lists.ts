import { z } from 'zod';

// The most items one list in an input may hold. Far more than anyone has payments or accounts, so
// it only stops requests that would turn into thousands of database reads
export const MAX_LIST_LENGTH = 500;

// A list of items, no longer than MAX_LIST_LENGTH
export const boundedList = <T extends z.ZodType>(item: T) =>
  z.array(item).max(MAX_LIST_LENGTH, `Send no more than ${MAX_LIST_LENGTH} items at once`);

const anyList = boundedList(z.unknown());

// The lists of payment ids the budget mutations take. Loose, so other fields come through untouched
export const paymentIds = z.looseObject({
  recurringPaymentIds: anyList.optional(),
  oneOffPaymentIds: anyList.nullish()
});

// Ids for the batch deletes
export const batchIds = z.looseObject({ ids: anyList });

// The payments assignPaymentAccounts moves
export const paymentAccounts = z.looseObject({ payments: anyList });
