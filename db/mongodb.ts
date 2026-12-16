import mongoose from 'mongoose';
import { logger } from '../utils/logger';
import { connectionString } from './connectionString';

// Rejects when the database can't be reached, so the caller decides what a failure means
export const connectToDatabase = () =>
  Promise.resolve()
    // A missing connection string is thrown here and logged by the catch below
    .then(() => mongoose.connect(connectionString().uri))
    .then(() => logger.info({ database: mongoose.connection.name }, 'MongoDB has been connected'))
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
