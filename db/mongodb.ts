import mongoose from 'mongoose';
import { OneOffPayment } from '../models/payment/OneOffPayment';
import { PaymentRecord } from '../models/payment/PaymentRecord';
import { logger } from '../utils/logger';
import { connectionString } from './connectionString';

const NAMESPACE_NOT_FOUND = 26;

/*
 * One-offs can share a name now, but a database from before still has the unique index that stopped
 * them, as Mongoose only adds indexes. Can go once it has run on live.
 */
export const dropOneOffNameIndex = async () => {
  try {
    const indexes = await OneOffPayment.collection.indexes();
    if (!indexes.some(index => index.name === 'budget_name_unique')) return;
    await OneOffPayment.collection.dropIndex('budget_name_unique');
    logger.info("Dropped the one-off payments' unique name index");
  } catch (err) {
    // A new database has no payments yet, so no index either
    if (err instanceof mongoose.mongo.MongoServerError && err.code === NAMESPACE_NOT_FOUND) return;
    // The app still works without this, short of repeating a one-off's name
    logger.error({ err }, "Couldn't drop the one-off payments' unique name index");
  }
};

/*
 * Records keep how much was paid now, but one-offs paid since the last payday were recorded without
 * it, and payday deletes the only other copy. Can go once it has run on live.
 */
export const keepOneOffAmounts = async () => {
  try {
    const paid = await OneOffPayment.find({ paidAt: { $ne: null } }).select({ amount: 1 });
    if (!paid.length) return;
    const { modifiedCount } = await PaymentRecord.bulkWrite(
      paid.map(({ _id, amount }) => ({
        updateMany: { filter: { oneOffPayment: _id, amount: null }, update: { $set: { amount } } }
      }))
    );
    if (modifiedCount) logger.info({ modifiedCount }, "Added paid one-offs' amounts to records");
  } catch (err) {
    // The app still works without this, short of a few amounts in the history
    logger.error({ err }, "Couldn't add paid one-offs' amounts to their records");
  }
};

// Rejects when the database can't be reached, so the caller decides what a failure means
export const connectToDatabase = () =>
  Promise.resolve()
    // A missing connection string is thrown here and logged by the catch below
    .then(() => mongoose.connect(connectionString().uri))
    .then(() => logger.info({ database: mongoose.connection.name }, 'MongoDB has been connected'))
    .then(dropOneOffNameIndex)
    .then(keepOneOffAmounts)
    .catch(err => {
      logger.error({ err }, 'MongoDB connection failed');
      throw err;
    });

// Connects at startup, and exits with a failure code if it can't, so a deploy with no database
// never replaces a working one. connect and exit are parameters so tests can pass their own.
export const connectOrExit = async (
  connect: () => Promise<unknown> = connectToDatabase,
  exit: (code: number) => unknown = code => process.exit(code)
) => {
  try {
    await connect();
    return true;
  } catch {
    // Already logged by connectToDatabase
    logger.fatal('Exiting: the server does not start without a database');
    exit(1);
    return false;
  }
};

const PING_TIMEOUT_MS = 2000;

// True when the database answers a ping. Never throws, and never says why it failed.
export const databaseIsUp = async () => {
  if (
    mongoose.connection.readyState !== mongoose.ConnectionStates.connected ||
    !mongoose.connection.db
  )
    return false;
  try {
    await mongoose.connection.db.admin().ping({ maxTimeMS: PING_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
};
