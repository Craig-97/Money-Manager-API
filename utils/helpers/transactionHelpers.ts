import mongoose, { type ClientSession } from 'mongoose';
import { CHANGED_AT_SAME_TIME } from '../errors/common';

// A clash with another change made at the same moment: the database's write conflict, or a
// document that changed since it was read
const isConflict = (error: unknown) => {
  const { name, code, errorLabelSet, writeErrors } = (error ?? {}) as {
    name?: string;
    code?: number;
    errorLabelSet?: Set<string>;
    writeErrors?: { code?: number }[];
  };
  return (
    name === 'VersionError' ||
    // Saving documents together (bulkSave) reports a changed document as an incomplete save
    name === 'MongooseBulkSaveIncompleteError' ||
    code === 112 ||
    !!writeErrors?.some(writeError => writeError.code === 112) ||
    !!errorLabelSet?.has('TransientTransactionError')
  );
};

/*
 * Runs the operations in one transaction, all or nothing. A temporary clash with another change at
 * the same moment (a write conflict) is retried, so the operations may run more than once: read
 * everything inside them, and change nothing outside the session. A clash that never clears is a
 * CHANGED_AT_SAME_TIME error, so the app can say so rather than "something went wrong".
 */
export const withTransaction = async <T>(
  operations: (session: ClientSession) => Promise<T>
): Promise<T> => {
  try {
    return await mongoose.connection.transaction(operations);
  } catch (error) {
    if (isConflict(error)) throw CHANGED_AT_SAME_TIME();
    throw error;
  }
};
