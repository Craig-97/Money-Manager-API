import type { ClientSession } from 'mongoose';
import { AccountChangeKind } from '../../constants/account/accountChangeKind';
import { AccountRecordKind } from '../../constants/account/accountRecordKind';
import { Account, type InterestAdded } from '../../models/account/Account';
import { AccountRecord } from '../../models/account/AccountRecord';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import { roundPence, ukDay } from '../../utils';

type AccountDocument = InstanceType<typeof Account>;

// Something that moved an account's balance, as its history lists it
interface AccountChange {
  id: string;
  kind: AccountChangeKind;
  date: Date;
  change: number;
  balanceAfter: number;
  // The payment, or for money moved, the other account
  name: string | null;
  createdAt: Date;
}

const NEWEST_FIRST = { createdAt: -1, _id: -1 } as const;
const MAX_HISTORY = 200;

/*
 * Notes a change to an account's balance that isn't a payment, at the balance it leaves: its
 * opening balance, one typed in, or interest added
 */
export const recordAccountChange = (
  account: AccountDocument,
  {
    kind,
    change,
    date = ukDay(),
    session
  }: { kind: AccountRecordKind; change: number; date?: Date; session?: ClientSession }
) =>
  new AccountRecord({
    budget: account.budget,
    account: account._id,
    kind,
    date,
    change,
    balanceAfter: account.balance
  }).save({ session: session ?? null });

// Where an account's history starts, at the balance it has
export const recordOpeningBalance = (account: AccountDocument, session?: ClientSession) =>
  recordAccountChange(account, {
    kind: AccountRecordKind.OPENING,
    change: account.balance,
    session
  });

// Interest the app added, each on its own date, at the balance each one left
export const recordInterestAdded = (
  account: AccountDocument,
  { added, session }: { added: InterestAdded[]; session: ClientSession }
) =>
  AccountRecord.insertMany(
    added.map(({ date, amount, balanceAfter }) => ({
      budget: account.budget,
      account: account._id,
      kind: AccountRecordKind.INTEREST,
      date,
      change: amount,
      balanceAfter
    })),
    { session }
  );

// Its own records keep the balance they left exactly; the rest is worked out from them
const ANCHORS: AccountChangeKind[] = [AccountChangeKind.OPENING, AccountChangeKind.BALANCE_SET];

/*
 * The payment records that moved an account's balance since a date. Narrowed by budget so it uses
 * the budget indexes, and to records that show up in the history so a limit counts only those.
 */
export const paymentRecordsFor = (account: AccountDocument, since: Date) =>
  PaymentRecord.find({
    budget: account.budget,
    $or: [{ account: account._id, balanceChange: { $ne: 0 } }, { 'transfer.account': account._id }],
    createdAt: { $gte: since }
  });

/*
 * Everything that moved an account's balance since its history started, newest first: its own
 * records, payments out of or into it, and money payments moved into it. The balance after each is
 * worked back from today's, starting again from each balance that was typed in, so a payment that's
 * undone simply drops out. A deleted payment that had records is archived, so what it paid stays.
 *
 * With a limit, only the newest `limit` of each source is read: a balance is worked back from
 * today's, so the newest changes don't depend on older ones.
 */
const loadChanges = async (account: AccountDocument, limit?: number): Promise<AccountChange[]> => {
  const ownQuery = AccountRecord.find({ account: account._id }).sort(NEWEST_FIRST);
  const own = await (limit ? ownQuery.limit(limit) : ownQuery).exec();
  const opening = limit
    ? await AccountRecord.findOne({ account: account._id, kind: AccountRecordKind.OPENING })
        .sort(NEWEST_FIRST)
        .exec()
    : own.find(record => record.kind === AccountRecordKind.OPENING);
  const since = opening?.createdAt ?? account.get('createdAt');
  const paymentQuery = paymentRecordsFor(account, since);
  const [payments, accounts] = await Promise.all([
    (limit ? paymentQuery.sort(NEWEST_FIRST).limit(limit) : paymentQuery).exec(),
    Account.find({ budget: account.budget }).select({ name: 1, paidInto: 1 }).lean().exec()
  ]);
  const nameOf = (id: unknown) => accounts.find(other => String(other._id) === String(id))?.name;
  const paidIntoName = accounts.find(other => other.paidInto)?.name ?? null;
  const id = String(account._id);

  const fromPayments = payments.flatMap(record => {
    const entries: Omit<AccountChange, 'balanceAfter'>[] = [];
    const at = { date: ukDay(record.createdAt), createdAt: record.createdAt };
    const into = record.transfer?.account;
    if (String(record.account) === id && record.balanceChange) {
      entries.push({
        id: record.id,
        kind: into ? AccountChangeKind.MOVE_OUT : AccountChangeKind.PAYMENT,
        change: record.balanceChange,
        name: into ? (nameOf(into) ?? null) : record.payment.name,
        ...at
      });
    }
    if (record.transfer && String(into) === id) {
      entries.push({
        id: `${record.id}:in`,
        kind: AccountChangeKind.MOVE_IN,
        change: record.transfer.amount,
        // A record that moved nothing out names no account: it came from where pay lands
        name: record.account ? (nameOf(record.account) ?? null) : paidIntoName,
        ...at
      });
    }
    return entries;
  });
  const fromOwn = own.map(record => ({
    id: record.id,
    kind: record.kind,
    change: record.change,
    name: null,
    date: record.date,
    createdAt: record.createdAt,
    stored: record.balanceAfter
  }));

  // Newest first, and by id when saved at the same moment, as the database queries sort, so the
  // year view and the newest-N view put the same changes in the same order
  const all = [...fromOwn, ...fromPayments].sort(
    (a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0)
  );
  let running = account.balance;
  return all.map(
    ({ stored, ...entry }: Omit<AccountChange, 'balanceAfter'> & { stored?: number }) => {
      const balanceAfter = ANCHORS.includes(entry.kind) && stored !== undefined ? stored : running;
      running = roundPence(balanceAfter - entry.change);
      return { ...entry, balanceAfter: roundPence(balanceAfter) };
    }
  );
};

// Loaded once however many of its fields ask
const changesOf = (account: AccountDocument): Promise<AccountChange[]> =>
  (account.$locals.changes as Promise<AccountChange[]> | undefined) ??
  (account.$locals.changes = loadChanges(account));

/* The latest `limit` changes, or all of one year's, newest first */
const history = async (
  account: AccountDocument,
  { limit, year }: { limit?: number | null; year?: number | null }
) => {
  if (year == null) {
    const count = Math.min(Math.max(limit ?? 50, 1), MAX_HISTORY);
    // Already loaded in full for its years, or only as many as asked for
    const loaded = account.$locals.changes as Promise<AccountChange[]> | undefined;
    return (await (loaded ?? loadChanges(account, count))).slice(0, count);
  }
  const changes = await changesOf(account);
  return changes.filter(change => change.date.getUTCFullYear() === year).slice(0, MAX_HISTORY);
};

// The years it has changes in, newest first, for paging through its history by year
const historyYears = async (account: AccountDocument) =>
  [...new Set((await changesOf(account)).map(change => change.date.getUTCFullYear()))].sort(
    (a, b) => b - a
  );

export const accountRecordResolvers = {
  Account: { history, historyYears }
};
