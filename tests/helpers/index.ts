import crypto from 'crypto';
import os from 'os';
import mongoose from 'mongoose';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createApp } from '../../app';
import { resetRateLimits } from '../../middleware/rateLimit';
import '../../models/user/User';
import '../../models/budget/Budget';
import '../../models/note/Note';
import '../../models/payment/OneOffPayment';
import '../../models/payday/Payday';
import '../../models/payment/RecurringPayment';
import '../../models/payment/PaymentRecord';

export interface GqlError {
  message: string;
  extensions?: { code?: string; [key: string]: unknown };
}

// Parsed GraphQL response body; data is left loosely typed because each test selects its own fields
export interface GqlBody {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
  errors?: GqlError[];
}

export type Variables = Record<string, unknown>;

let ctx: Awaited<ReturnType<typeof createApp>>;

// Starts the real express + apollo stack against an isolated database for this test file
export const setupTestApp = async () => {
  const dbName = `test_${crypto.randomBytes(6).toString('hex')}`;
  // The mongodb driver loads os via dynamic import(), which fails inside jest's CommonJS sandbox,
  // so provide it explicitly or the connection handshake is sent without client metadata.
  await mongoose.connect(process.env.MONGO_TEST_URI as string, {
    dbName,
    runtimeAdapters: { os }
  });
  // Unique indexes are relied on for duplicate detection, so make sure they exist
  await Promise.all(Object.values(mongoose.models).map(model => model.syncIndexes()));
  ctx = await createApp();
};

export const teardownTestApp = async () => {
  await ctx.server.stop();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
};

// Waits for something that happens after a response has gone, like a reset email being sent
export const waitFor = async (check: () => boolean, timeoutMs = 3000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

export const clearDatabase = async () => {
  // Every test starts from a client that hasn't made any login or reset attempts
  await resetRateLimits();
  await Promise.all(Object.values(mongoose.models).map(model => model.deleteMany({})));
};

// supertest agent bound to the app for non-GraphQL assertions
export const agent = () => request(ctx.app);

// Sends a GraphQL operation through HTTP, returning the full supertest response
export const gqlRaw = (query: string, variables?: Variables, token?: string, cookie?: string) => {
  const req = request(ctx.app).post('/graphql').set('Content-Type', 'application/json');
  if (token) req.set('Authorization', `Bearer ${token}`);
  if (cookie) req.set('Cookie', cookie);
  return req.send({ query, variables });
};

// Sends a GraphQL operation and returns the parsed body ({ data, errors })
export const gql = async (
  query: string,
  variables?: Variables,
  token?: string,
  cookie?: string
): Promise<GqlBody> => (await gqlRaw(query, variables, token, cookie)).body;

// The name=value part of the refresh cookie a response set, to send back like a browser would
export const refreshCookieFrom = (res: { headers: Record<string, unknown> }) => {
  const header = res.headers['set-cookie'] as string[] | undefined;
  return header?.find(cookie => cookie.startsWith('mm_refresh='))?.split(';')[0];
};

/*
 * What the app sends to mark recurring payments paid: each id with the date it's paying, here
 * whichever is next. An id that isn't a payment's goes with today, for the API to turn down.
 */
export const payingNext = async (ids: string[]) => {
  const found = await mongoose
    .model('RecurringPayment')
    .find({ _id: { $in: ids.filter(id => mongoose.isValidObjectId(id)) } })
    .lean<{ _id: mongoose.Types.ObjectId; nextDueDate?: Date | null }[]>();
  const due = new Map(found.map(payment => [payment._id.toString(), payment.nextDueDate]));
  return ids.map(id => ({
    recurringPaymentId: id,
    nextDueDate: (due.get(id.toLowerCase()) ?? new Date()).toISOString().slice(0, 10)
  }));
};

/* What a debt owes, which the app sends with an overpayment */
export const owedOn = async (id: string) =>
  (
    await mongoose
      .model('RecurringPayment')
      .findById(id)
      .lean<{ debt?: { balance: number } | null }>()
  )?.debt?.balance ?? 0;

/* What the app sends to skip recurring payments: the same as paying, each id with its next date */
export const skippingNext = payingNext;

/*
 * What the app sends to undo recurring payments' pays and skips: each id with the record it's
 * undoing, here whichever is latest. A payment with none (or an id that isn't a payment's) goes
 * with a new id, which finds nothing to undo.
 */
export const undoingLatest = async (ids: string[]) => {
  const records = await mongoose
    .model('PaymentRecord')
    .find({
      recurringPayment: { $in: ids.filter(id => mongoose.isValidObjectId(id)) },
      open: true,
      kind: { $in: ['PAID', 'SKIPPED'] }
    })
    .sort({ createdAt: -1, _id: -1 })
    .lean<{ _id: mongoose.Types.ObjectId; recurringPayment: mongoose.Types.ObjectId }[]>();
  const latest = new Map<string, string>();
  for (const record of records) {
    const key = record.recurringPayment.toString();
    if (!latest.has(key)) latest.set(key, record._id.toString());
  }
  return ids.map(id => ({
    recurringPaymentId: id,
    recordId: latest.get(id.toLowerCase()) ?? new mongoose.Types.ObjectId().toString()
  }));
};

// Returns the first error's code or undefined
export const errorCode = (body: GqlBody) => body.errors?.[0]?.extensions?.code;

export const expiredToken = (userId: string) =>
  jwt.sign({ userId, email: 'x@x.com' }, process.env.JWT_KEY as string, { expiresIn: -10 });

const REGISTER = `
  mutation ($input: RegisterInput!) {
    registerAndLogin(input: $input) { token tokenExpiration user { id email firstName surname budget } }
  }
`;

const CREATE_BUDGET = `
  mutation ($input: CreateBudgetInput!) {
    createBudget(input: $input) { success budget { id bankBalance monthlyIncome } }
  }
`;

let counter = 0;

export interface TestUser {
  id: string;
  email: string;
  firstName: string;
  surname: string;
  budget: string | null;
}

export interface Credentials {
  token: string;
  user: TestUser;
  email: string;
  password: string;
}

interface CreateUserOptions {
  withBudget?: boolean;
  // Extra fields merged into the createBudget input (payday, recurringPayments, ...)
  budget?: Variables;
}

// Registers a user (and optionally a budget) and returns their credentials
export async function createUserWithBudget(
  options: CreateUserOptions & { withBudget: false }
): Promise<Credentials>;
export async function createUserWithBudget(
  options?: CreateUserOptions
): Promise<Credentials & { budgetId: string }>;
export async function createUserWithBudget({
  withBudget = true,
  budget = {}
}: CreateUserOptions = {}): Promise<Credentials & { budgetId?: string }> {
  counter += 1;
  const email = `user${counter}-${crypto.randomBytes(3).toString('hex')}@example.com`;
  const password = 'Password123!';
  const registered = await gql(REGISTER, {
    input: { email, password, firstName: 'Test', surname: `User${counter}` }
  });
  const { token, user } = registered.data.registerAndLogin;
  if (!withBudget) return { token, user, email, password };

  const created = await gql(
    CREATE_BUDGET,
    { input: { bankBalance: 1000, monthlyIncome: 2000, ...budget } },
    token
  );
  const budgetId = created.data.createBudget.budget.id;
  return { token, user, email, password, budgetId };
}

/*
 * Sets what a debt has built up in interest and from which day it carries on counting, as if time
 * had passed. With only a day, nothing has built up and it counts from then.
 */
export const debtInterestFrom = async (
  paymentId: string,
  { day, accrued = 0 }: { day: string; accrued?: number }
) => {
  await mongoose
    .model('RecurringPayment')
    .updateOne(
      { _id: paymentId },
      { $set: { 'debt.accrued': accrued, 'debt.accruedTo': new Date(`${day}T00:00:00Z`) } }
    );
};
