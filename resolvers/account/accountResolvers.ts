import type { Request } from 'express';
import type { ClientSession, Types } from 'mongoose';
import { AccountKind } from '../../constants/account/accountKind';
import { AccountRecordKind } from '../../constants/account/accountRecordKind';
import { InterestFrequency } from '../../constants/account/interestFrequency';
import { PaymentType } from '../../constants/payment/paymentType';
import { checkAuth, checkBudgetAccess, holdBudget } from '../../middleware/isAuth';
import { Account, type AccountInterest } from '../../models/account/Account';
import { AccountRecord } from '../../models/account/AccountRecord';
import { OneOffPayment } from '../../models/payment/OneOffPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import {
  IN_USE,
  RecurringPayment,
  type RecurringPaymentDocument
} from '../../models/payment/RecurringPayment';
import type {
  AccountInterestInput,
  AssignPaymentAccountsInput,
  CreateAccountInput,
  UpdateAccountBalancesInput,
  UpdateAccountInput
} from '../../types/account/accountTypes';
import {
  ACCOUNT_NOT_ALLOWED,
  ACCOUNT_EXISTS,
  ACCOUNT_NOT_FOUND,
  isSameName,
  INTEREST_DATE_PASSED,
  PAID_INTO_ACCOUNT_FIXED,
  PAID_INTO_ACCOUNT_MISSING,
  PAID_INTO_NOT_SPENDING,
  PAYS_INTO_NOT_ALLOWED,
  PAYS_INTO_SAME_ACCOUNT,
  RECURRING_PAYMENT_NOT_FOUND,
  accountBalances,
  accountInput,
  budgetOrThrow,
  newAccount,
  ownDocumentOrThrow,
  parseInput,
  paymentAccounts,
  roundPence,
  withTransaction,
  fromIsoDay,
  nextMonthlyDate,
  ukDay,
  accrueSavings,
  addDueInterest,
  savingsAccruedTo
} from '../../utils';
import { accountChangeRecord, openingRecord, recordInterestAdded } from './accountRecordResolvers';

type AccountDocument = InstanceType<typeof Account>;
type BudgetId = Types.ObjectId | string;
type AccountId = Types.ObjectId | string;

/* The account in a budget that pay lands in. Payments that don't name an account use it too. */
export const paidIntoAccountOf = async (budget: BudgetId, session?: ClientSession) => {
  const account = await Account.findOne({ budget, paidInto: true }).session(session ?? null);
  if (!account) throw PAID_INTO_ACCOUNT_MISSING();
  return account;
};

/*
 * Before an account's balance changes: adds the interest that's come due, each payment on its own
 * date, then builds up what's earned since. So every day's interest is on the balance it was earned
 * on, and a payment that's passed isn't counted into the next one at the new balance.
 */
export const addInterestDue = async (account: AccountDocument, session: ClientSession) => {
  const before = account.interest?.added?.length ?? 0;
  if (addDueInterest(account)) {
    const added = account.interest?.added?.slice(before) ?? [];
    if (added.length) await recordInterestAdded(account, { added, session });
  }
  accrueSavings(account);
};

/*
 * The account an expense that names none is recorded on, from its budget's accounts: where pay
 * lands, once there's more than one to spend from. With only one, none needs naming, and they
 * follow where pay lands.
 */
export const expenseAccountOf = (accounts: AccountDocument[]) => {
  const spending = accounts.filter(account => account.kind === AccountKind.SPENDING);
  return spending.length > 1 ? (spending.find(account => account.paidInto)?._id ?? null) : null;
};

/*
 * Once there's more than one account to spend from, every recurring expense says which: any that
 * don't are recorded on where pay lands, which is where they've been going out of. So none are ever
 * left without one.
 */
export const recordPaymentAccounts = async (budget: BudgetId, session: ClientSession) => {
  const account = expenseAccountOf(await accountsOf(budget, session));
  if (!account) return;
  await RecurringPayment.updateMany(
    { budget, type: PaymentType.EXPENSE, account: null },
    { $set: { account } }
  ).session(session);
};

/*
 * Payments that name an account that's going, or an expense whose account becomes savings: they
 * move to where pay lands, by name while there's still more than one to spend from
 */
const moveOffAccount = async (
  account: AccountDocument,
  { expenses, session }: { expenses: boolean; session: ClientSession }
) => {
  const filter = {
    budget: account.budget,
    account: account._id,
    ...(expenses ? { type: PaymentType.EXPENSE } : {})
  };
  const to = expenseAccountOf(await accountsOf(account.budget, session));
  await RecurringPayment.updateMany(filter, { $set: { account: to } }).session(session);
  await OneOffPayment.updateMany(filter, { $set: { account: to } }).session(session);
};

/*
 * Sets a balance the user typed in, dated now so the app can say how old it is. A different figure
 * goes in the account's history, as the record returned for the caller to save with the account; the
 * same one only says it's been checked.
 */
const setBalance = async (account: AccountDocument, balance: number, session: ClientSession) => {
  // Interest so far was earned on the balance before. What isn't paid yet carries on.
  await addInterestDue(account, session);
  const change = roundPence(balance - account.balance);
  account.balance = balance;
  // Checked against the bank, so interest the app added has been too
  if (account.interest) account.interest.added = [];
  account.balanceUpdatedAt = new Date();
  return change
    ? accountChangeRecord(account, { kind: AccountRecordKind.BALANCE_SET, change })
    : null;
};

// Where pay lands first, then the other spending accounts, then savings, each oldest first
const listOrder = (account: AccountDocument) =>
  account.paidInto ? 0 : account.kind === AccountKind.SPENDING ? 1 : 2;

export const accountsOf = async (budget: BudgetId, session?: ClientSession) =>
  (
    await Account.find({ budget })
      .sort({ createdAt: 1, _id: 1 })
      .session(session ?? null)
      .exec()
  ).toSorted((a, b) => listOrder(a) - listOrder(b));

/* The bank balance on the dashboard: the accounts that count in free to spend, added up */
export const countedTotal = (accounts: { counts?: boolean; balance: number }[]) =>
  roundPence(
    accounts
      .filter(account => account.counts)
      .reduce((total, account) => total + account.balance, 0)
  );

/*
 * The accounts a payment names, which have to be among its budget's: an expense goes out of a
 * spending account and an income can land in any account. Moving money to another account is for an
 * expense that isn't a debt, into a different account from the one it goes out of.
 */
export const checkPaymentAccounts = (
  payment: {
    type?: string;
    debt?: unknown;
    account?: AccountId | null;
    paysInto?: AccountId | null;
  },
  accounts: AccountDocument[]
) => {
  const inBudget = (id: AccountId, field: 'account' | 'paysInto') => {
    const found = accounts.find(account => account._id.equals(id));
    if (!found) throw ACCOUNT_NOT_ALLOWED(id, field);
    return found;
  };
  const named = payment.account ? inBudget(payment.account, 'account') : null;
  if (named && payment.type === PaymentType.EXPENSE && named.kind !== AccountKind.SPENDING) {
    throw ACCOUNT_NOT_ALLOWED(payment.account, 'account');
  }
  if (payment.paysInto) {
    if (payment.type !== PaymentType.EXPENSE || payment.debt) throw PAYS_INTO_NOT_ALLOWED();
    const into = inBudget(payment.paysInto, 'paysInto');
    const from = named ?? accounts.find(account => account.paidInto);
    if (!from) throw PAID_INTO_ACCOUNT_MISSING();
    if (into._id.equals(from._id)) throw PAYS_INTO_SAME_ACCOUNT();
  }
};

/*
 * Interest as it's kept: a monthly payment's next date from its day, the others' from the date
 * given, which has to be after today. Only savings earn it. A new one counts from today, from
 * what the bank says is pending if it's given, or else from the last payment.
 */
export const interestOf = (
  input: AccountInterestInput | null | undefined,
  { savings }: { savings: boolean }
) => {
  if (!input || !savings) return null;
  const { rate, frequency } = input;
  const today = ukDay();
  // Without the bank's figure it counts from the last payment, as it would have been earning
  const fresh = {
    accrued: frequency ? (input.pending ?? 0) : 0,
    accruedTo: frequency && input.pending != null ? today : null
  };
  if (!frequency) return { rate, frequency: null, day: null, nextDate: null, ...fresh };
  if (frequency === InterestFrequency.MONTHLY) {
    const day = input.day!;
    return { rate, frequency, day, nextDate: nextMonthlyDate(day, today), ...fresh };
  }
  const nextDate = fromIsoDay(input.nextDate!.slice(0, 10));
  if (nextDate <= today) throw INTEREST_DATE_PASSED();
  return { rate, frequency, day: nextDate.getUTCDate(), nextDate, ...fresh };
};

const withBudget = async (account: AccountDocument | null, budgetId: BudgetId) => ({
  account,
  budget: await budgetOrThrow(budgetId),
  success: true
});

/*
 * What a new account starts with: savings unless it says otherwise. Spending money counts in free
 * to spend and money put aside doesn't, unless the user says otherwise.
 */
export const newAccountFields = ({
  kind,
  counts,
  interest,
  purpose
}: {
  kind?: AccountKind | null;
  counts?: boolean | null;
  interest?: AccountInterestInput | null;
  purpose?: string | null;
}) => {
  const accountKind = kind ?? AccountKind.SAVINGS;
  return {
    kind: accountKind,
    counts: counts ?? accountKind === AccountKind.SPENDING,
    interest: interestOf(interest, { savings: accountKind === AccountKind.SAVINGS }),
    purpose: purpose ?? null,
    balanceUpdatedAt: new Date()
  };
};

// Makes an account the one pay lands in, taking that off the old one first: one account per budget
// is where pay lands
const makePaidInto = async (account: AccountDocument, session: ClientSession) => {
  await Account.updateMany(
    { budget: account.budget, paidInto: true },
    { $set: { paidInto: false } }
  ).session(session);
  account.paidInto = true;
};

// No two accounts in a budget share a name, whatever the case, so adding one twice is refused. Runs
// in a transaction that holds the budget.
const checkAccountName = async (account: AccountDocument, name: string, session: ClientSession) => {
  const taken = (await accountsOf(account.budget, session)).some(
    other => !other._id.equals(account._id) && isSameName(other.name, name)
  );
  if (taken) throw ACCOUNT_EXISTS(name);
};

// A new account. A spending account can be made where pay lands, moving that from the account it
// was, and then it always counts.
const createAccount = async (
  _: unknown,
  { input }: { input: CreateAccountInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, name, kind, balance, counts, paidInto, interest, purpose, iconUrl } =
    parseInput(newAccount, input);
  const spending = kind === AccountKind.SPENDING;
  if (paidInto && !spending) throw PAID_INTO_NOT_SPENDING();
  if (paidInto && counts === false) throw PAID_INTO_ACCOUNT_FIXED('kept out of free to spend');

  const account = new Account({
    budget: budgetId,
    name,
    balance,
    iconUrl,
    ...newAccountFields({ kind, counts: paidInto ? true : counts, interest, purpose })
  });
  // Its history starts at the balance it's added with. Another account to spend from: payments
  // that don't say which they go out of are recorded on where pay lands, once that's settled.
  return withTransaction(async session => {
    const budget = await holdBudget(budgetId, req, session);
    await checkAccountName(account, name, session);
    if (paidInto) await makePaidInto(account, session);
    await account.save({ session });
    await openingRecord(account).save({ session });
    if (spending) await recordPaymentAccounts(budgetId, session);
    return { account, budget, success: true };
  });
};

/*
 * Only what's given changes. A balance that's set is dated now, even if it's the same figure: the
 * user has checked it. Making an account where pay lands moves that from the account it was, and it
 * always counts in free to spend. An account that becomes savings stops paying for expenses: they
 * go out of where pay lands instead.
 */
const updateAccount = async (
  _: unknown,
  { id, input }: { id: string; input: UpdateAccountInput },
  req: Request
) => {
  checkAuth(req);
  const account = await ownDocumentOrThrow(Account, { id, req, notFound: ACCOUNT_NOT_FOUND });
  const { name, kind, balance, counts, paidInto, interest, purpose, iconUrl } = parseInput(
    accountInput,
    input
  );

  const nextKind = kind ?? account.kind;
  const spending = nextKind === AccountKind.SPENDING;
  if (account.paidInto && !spending) throw PAID_INTO_ACCOUNT_FIXED('made savings');
  if (paidInto && !spending) throw PAID_INTO_NOT_SPENDING();
  const paidIntoNext = account.paidInto || paidInto === true;
  if (paidIntoNext && counts === false) throw PAID_INTO_ACCOUNT_FIXED('kept out of free to spend');
  const becameSavings = account.kind === AccountKind.SPENDING && !spending;
  const becameSpending = account.kind !== AccountKind.SPENDING && spending;

  return withTransaction(async session => {
    if (name !== undefined && name !== account.name) {
      await holdBudget(account.budget, req, session);
      await checkAccountName(account, name, session);
    }
    // What's due or built up so far is counted at the balance and rate from before
    await addInterestDue(account, session);
    const builtUp = account.interest?.frequency
      ? { accrued: account.interest.accrued ?? 0, accruedTo: account.interest.accruedTo ?? null }
      : null;
    if (name !== undefined) account.name = name;
    if (balance !== undefined) {
      const record = await setBalance(account, balance, session);
      await record?.save({ session });
    }
    if (kind !== undefined) account.kind = kind;
    if (paidIntoNext) account.counts = true;
    else if (counts !== undefined) account.counts = counts;
    // Money to spend counts in free to spend and money put aside doesn't, unless the user says
    // otherwise
    else if (becameSavings) account.counts = false;
    else if (becameSpending) account.counts = true;
    // Only savings earn interest, so an account that becomes one to spend from stops
    if (interest !== undefined) {
      const next = interestOf(interest, { savings: !spending });
      // A new rate, day or frequency carries on from what's built up, which is still to be paid,
      // unless the bank's pending figure is given in its place
      const carryOn = next?.frequency && builtUp && interest?.pending == null;
      account.interest = carryOn ? { ...next, ...builtUp } : next;
    } else if (becameSpending) account.interest = null;
    if (purpose !== undefined) account.purpose = purpose;
    if (iconUrl !== undefined) account.iconUrl = iconUrl;

    if (paidInto && !account.paidInto) await makePaidInto(account, session);
    // Saved first, so the accounts left to spend from are counted as they are now
    await account.save({ session });
    if (becameSavings) await moveOffAccount(account, { expenses: true, session });
    if (becameSpending) await recordPaymentAccounts(account.budget, session);
    return { account, budget: await budgetOrThrow(account.budget, session), success: true };
  });
};

/*
 * One-offs paid from an account that's going have nothing left to put right, so editing, deleting or
 * undoing them no longer changes a balance: the account pay lands in never had the money taken off
 */
const forgetPaidOneOffs = async (account: AccountDocument, session: ClientSession) => {
  const filter = {
    budget: account.budget,
    account: account._id,
    oneOffPayment: { $ne: null },
    open: true
  };
  const ids = await PaymentRecord.distinct('oneOffPayment', filter).session(session);
  if (!ids.length) return;
  await PaymentRecord.updateMany(filter, { $set: { balanceChange: 0 } }).session(session);
  await OneOffPayment.updateMany(
    { _id: { $in: ids } },
    { $set: { balanceChange: 0, paidAccount: null } }
  ).session(session);
};

// Deletes an account, never the one pay lands in. Payments that used it go out of, or into, where
// pay lands instead, and ones that moved money into it carry on as plain expenses.
const deleteAccount = async (_: unknown, { id }: { id: string }, req: Request) => {
  checkAuth(req);
  const account = await ownDocumentOrThrow(Account, { id, req, notFound: ACCOUNT_NOT_FOUND });
  if (account.paidInto) throw PAID_INTO_ACCOUNT_FIXED('deleted');

  await withTransaction(async session => {
    await RecurringPayment.updateMany(
      { budget: account.budget, paysInto: account._id },
      { $set: { paysInto: null } }
    ).session(session);
    // Deleted first, so the accounts left to spend from are counted without it
    const { deletedCount } = await Account.deleteOne({ _id: account._id }).session(session);
    // Another delete of the same account got there first
    if (!deletedCount) throw ACCOUNT_NOT_FOUND(id);
    await AccountRecord.deleteMany({ account: account._id }).session(session);
    await moveOffAccount(account, { expenses: false, session });
    await forgetPaidOneOffs(account, session);
    if (!account.counts) {
      await PaymentRecord.updateMany(
        { budget: account.budget, account: account._id },
        { $set: { keptOut: true } }
      ).session(session);
    }
  });
  return withBudget(null, account.budget);
};

// Several balances at once, as typed in: the dashboard's bank balance when it's made of several
// accounts
const updateAccountBalances = async (
  _: unknown,
  { input }: { input: UpdateAccountBalancesInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, balances } = parseInput(accountBalances, input);
  await checkBudgetAccess(budgetId, req);

  return withTransaction(async session => {
    await setBalances(budgetId, { balances, session });
    return { budget: await budgetOrThrow(budgetId, session), success: true };
  });
};

/*
 * Which account each of several recurring payments uses, set together: setting up accounts once
 * there's more than one to spend from. None goes back to the account pay lands in.
 */
const assignPaymentAccounts = async (
  _: unknown,
  { input }: { input: AssignPaymentAccountsInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, payments } = parseInput(paymentAccounts, input);
  await checkBudgetAccess(budgetId, req);

  return withTransaction(async session => {
    // Read once and written together, so the number of database calls doesn't grow with the payments
    const accounts = await accountsOf(budgetId, session);
    const found = await RecurringPayment.find({
      _id: { $in: payments.map(({ recurringPaymentId }) => recurringPaymentId) },
      budget: budgetId,
      ...IN_USE
    }).session(session);
    const byId = new Map(found.map(payment => [payment.id, payment]));
    const changed = new Set<RecurringPaymentDocument>();
    for (const { recurringPaymentId, accountId } of payments) {
      const payment = byId.get(recurringPaymentId.toLowerCase());
      if (!payment) throw RECURRING_PAYMENT_NOT_FOUND(recurringPaymentId);
      const account = accountId ?? null;
      checkPaymentAccounts(
        { type: payment.type, debt: payment.debt, account, paysInto: payment.paysInto },
        accounts
      );
      if (String(payment.account ?? null) === String(account)) continue;
      payment.set('account', account);
      payment.increment();
      changed.add(payment);
    }
    await RecurringPayment.bulkSave([...changed], { session });
    return { budget: await budgetOrThrow(budgetId, session), success: true };
  });
};

/*
 * Sets balances the user typed in on a budget's accounts; each has to be in that budget. The
 * accounts are read once, and saved together with their history.
 */
export const setBalances = async (
  budget: BudgetId,
  {
    balances,
    session
  }: { balances: { accountId: string; balance: number }[]; session: ClientSession }
) => {
  const accounts = await accountsOf(budget, session);
  const changed = new Set<AccountDocument>();
  const records = [];
  // Sequential: operations within a transaction session can't run in parallel
  for (const { accountId, balance } of balances) {
    const account = accounts.find(found => found._id.equals(accountId));
    if (!account) throw ACCOUNT_NOT_FOUND(accountId);
    const record = await setBalance(account, balance, session);
    if (record) records.push(record);
    changed.add(account);
  }
  await Account.bulkSave([...changed], { session });
  await AccountRecord.insertMany(records, { session });
};

// A payment's accounts as ids, or null for the one pay lands in
export const accountFields = {
  account: (payment: { account?: Types.ObjectId | null }) =>
    payment.account ? String(payment.account) : null
};

/*
 * Adds savings interest that's come since the app was last opened, on each payment's own date, so
 * nobody has to. It isn't a balance the user typed in, so how old the balance is stays as it was.
 * The accounts are read and written in one transaction, with the history records, so a payment
 * marked paid at the same moment, or another tab adding the same interest, can't be overwritten:
 * the database turns the clash into a conflict rather than a lost update.
 */
const catchUpInterest = async (_: unknown, { budgetId }: { budgetId: string }, req: Request) => {
  checkAuth(req);
  await checkBudgetAccess(budgetId, req);
  await withTransaction(async session => {
    const today = ukDay();
    const due = await Account.find({
      budget: budgetId,
      'interest.nextDate': { $lte: today }
    }).session(session);
    // Sequential: operations within a transaction session can't run in parallel
    for (const account of due) {
      const before = account.interest!.added?.length ?? 0;
      if (!addDueInterest(account, today)) continue;
      await account.save({ session });
      const added = account.interest?.added?.slice(before) ?? [];
      if (added.length) await recordInterestAdded(account, { added, session });
    }
  });
  return withBudget(null, budgetId);
};

type InterestDocument = AccountInterest & { ownerDocument: () => AccountDocument };

/*
 * What's built up and from when, as the app shows it: interest that hasn't been counted yet counts
 * from the last payment
 */
const interestFields = {
  accrued: (interest: InterestDocument) => interest.accrued ?? 0,
  accruedTo: (interest: InterestDocument) => savingsAccruedTo(interest.ownerDocument())
};

// One of the signed-in user's accounts, e.g. to read its history
const findAccount = async (_: unknown, { id }: { id: string }, req: Request) => {
  checkAuth(req);
  return ownDocumentOrThrow(Account, { id, req, notFound: ACCOUNT_NOT_FOUND });
};

export const accountResolvers = {
  Query: { account: findAccount },
  AccountInterest: interestFields,
  Mutation: {
    createAccount,
    updateAccount,
    deleteAccount,
    updateAccountBalances,
    assignPaymentAccounts,
    catchUpInterest
  }
};
