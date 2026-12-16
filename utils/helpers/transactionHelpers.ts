import mongoose, { type ClientSession } from 'mongoose';

export const withTransaction = async <T>(
  operations: (session: ClientSession) => Promise<T>
): Promise<T> => {
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const result = await operations(session);
    await session.commitTransaction();
    return result;
  } catch (error) {
    await session.abortTransaction();
    throw error;
  } finally {
    // Awaited so a failure can't go unhandled, but it must not hide the error from the operations
    await session.endSession().catch(() => undefined);
  }
};
