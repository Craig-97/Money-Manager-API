import type { Types } from 'mongoose';
import type { Request } from 'express';
import { PaymentType } from '../../constants/payment/paymentType';
import { PaymentRecordKind } from '../../constants/payment/paymentRecordKind';
import { LeftOverOutcome } from '../../constants/payday/leftOverOutcome';
import { AccountKind, PAID_INTO_KEY } from '../../constants/account/accountKind';
import { checkBudgetAccess, checkAuth } from '../../middleware/isAuth';
import { Account } from '../../models/account/Account';
import { AccountRecord } from '../../models/account/AccountRecord';
import { Budget, type BudgetDocument } from '../../models/budget/Budget';
import { User } from '../../models/user/User';
import { Note } from '../../models/note/Note';
import { OneOffPayment, type OneOffPaymentDocument } from '../../models/payment/OneOffPayment';
import { Payday } from '../../models/payday/Payday';
import {
  IN_USE,
  RecurringPayment,
  type RecurringPaymentDocument
} from '../../models/payment/RecurringPayment';
import {
  PaymentRecord,
  type RecordDebt,
  type RecordTransfer
} from '../../models/payment/PaymentRecord';
import type {
  CreateBudgetInput,
  UpdateBudgetInput,
  MarkPaymentsPaidInput,
  PayRecurringPaymentInput,
  MarkPaymentsUnpaidInput,
  SkipRecurringPaymentsInput,
  StartPaydayCycleInput,
  LogDebtOverpaymentInput,
  UndoDebtOverpaymentInput
} from '../../types/budget/budgetTypes';
import {
  bankHolidaysFor,
  budgetMoves,
  datesOutBefore,
  goesOutOn,
  moveOf,
  movesWith
} from '../../utils/payday';
import {
  USER_NOT_FOUND,
  BUDGET_NOT_LINKED,
  BUDGET_EXISTS,
  BUDGET_UPDATE_FAILED,
  RECURRING_PAYMENT_NOT_FOUND,
  PAYMENT_NOT_FOUND,
  PAYMENT_EXISTS,
  DEBT_NOT_TRACKED,
  OVERPAYMENT_TOO_LARGE,
  PAYMENT_RECORD_NOT_FOUND,
  PAYMENT_RECORD_CLOSED,
  ACCOUNT_EXISTS,
  ACCOUNT_NOT_ALLOWED,
  DEBT_BALANCE_CHANGED,
  PAYDAY_ALREADY_STARTED,
  PAYDAY_IN_FUTURE,
  PAYMENT_DATE_CHANGED,
  budgetOrThrow,
  roundPence,
  withBalanceDate,
  withTransaction,
  firstRepeatedName,
  parseInput,
  markPaid,
  markUnpaid,
  undoOverpayment,
  newBudget,
  budgetInput,
  paydayCycle,
  skipRecurring,
  debtOverpayment,
  fromIsoDay,
  accrueDebt,
  payDebtOn,
  addDays,
  nextOccurrence,
  ukDay
} from '../../utils';
import { Writes } from '../payment/paymentWrites';
import {
  accountsOf,
  checkPaymentAccounts,
  countedTotal,
  expenseAccountOf,
  paidIntoAccountOf,
  setBalances,
  newAccountFields
} from '../account/accountResolvers';
import { openingRecord } from '../account/accountRecordResolvers';
import {
  balanceSetRecord,
  checkLatestDebtChange,
  cycleRecords,
  openRecords,
  snapshotOf,
  withOpenRecords
} from '../payment/paymentRecordResolvers';

// One of the signed-in user's budgets, or their default budget when no id is given
const findBudget = async (_: unknown, { id }: { id?: string | null }, req: Request) => {
  checkAuth(req);

  // The access check returns the budget it found; the user's own was read with the token
  if (id) return checkBudgetAccess(id, req);
  // Setup isn't finished until the user has a budget
  if (!req.userBudgetId) {
    throw BUDGET_NOT_LINKED();
  }
  return budgetOrThrow(req.userBudgetId);
};

// A new budget for the signed-in user, with any payments and payday set up alongside it
const createBudget = async (_: unknown, { input }: { input: CreateBudgetInput }, req: Request) => {
  checkAuth(req);
  const {
    bankBalance,
    paidIntoName,
    accounts = [],
    monthlyIncome,
    oneOffPayments = [],
    recurringPayments = [],
    payday
  } = parseInput(newBudget, input);

  return withTransaction(async session => {
    const user = await User.findById(req.userId).session(session);
    if (!user) {
      throw USER_NOT_FOUND(req.userId);
    }

    // One budget each for now
    const existingBudget = await Budget.findOne({ user: user._id }).session(session);
    if (existingBudget) {
      throw BUDGET_EXISTS(existingBudget.id);
    }

    const budget = await new Budget({
      monthlyIncome,
      user: user._id,
      // Setup starts the first cycle, so the payday prompt waits for the next payday
      cycleStartedOn: ukDay()
    }).save({ session });

    // Where pay lands, holding the balance the user started with, then the other accounts. Payments
    // set up alongside them name them by key.
    const paidInto = new Account({
      budget: budget._id,
      name: paidIntoName ?? 'Current account',
      kind: AccountKind.SPENDING,
      paidInto: true,
      balance: bankBalance,
      counts: true,
      balanceUpdatedAt: new Date()
    });
    const newAccounts = [paidInto];
    const keys = new Map<string, Types.ObjectId>([[PAID_INTO_KEY, paidInto._id]]);
    for (const { key, kind, counts, interest, purpose, ...account } of accounts ?? []) {
      const added = new Account({
        ...account,
        budget: budget._id,
        ...newAccountFields({ kind, counts, interest, purpose })
      });
      newAccounts.push(added);
      keys.set(key, added._id);
    }
    const repeatedAccount = firstRepeatedName(newAccounts.map(account => account.name));
    if (repeatedAccount) throw ACCOUNT_EXISTS(repeatedAccount);
    await Account.insertMany(newAccounts, { session });
    await AccountRecord.insertMany(newAccounts.map(openingRecord), { session });
    const idOf = (key: string | null | undefined, field: 'account' | 'paysInto') => {
      if (!key) return null;
      const id = keys.get(key);
      if (!id) throw ACCOUNT_NOT_ALLOWED(key, field);
      return id;
    };

    // The budget the app opens when it isn't given one
    user.budget = budget._id;
    await user.save({ session });

    // The budget is new, so the only names that can clash are the ones being set up together
    const repeated = firstRepeatedName(
      [...(oneOffPayments ?? []), ...(recurringPayments ?? [])].map(payment => payment.name)
    );
    if (repeated) throw PAYMENT_EXISTS(repeated);

    const oneOffs = (oneOffPayments ?? []).map(payment => {
      const mapped = { ...payment, account: idOf(payment.account, 'account') };
      checkPaymentAccounts(mapped, newAccounts);
      return new OneOffPayment({ ...mapped, budget: budget._id });
    });
    // With more than one account to spend from, each expense says which it goes out of
    const expenseAccount = expenseAccountOf(newAccounts);
    const recurring = (recurringPayments ?? []).map(payment => {
      const mapped = {
        ...payment,
        account:
          idOf(payment.account, 'account') ??
          (payment.type === PaymentType.EXPENSE ? expenseAccount : null),
        paysInto: idOf(payment.paysInto, 'paysInto')
      };
      checkPaymentAccounts(mapped, newAccounts);
      return new RecurringPayment({
        ...mapped,
        debt: withBalanceDate(payment.debt),
        budget: budget._id
      });
    });
    await OneOffPayment.insertMany(oneOffs, { session });
    await RecurringPayment.insertMany(recurring, { session });
    // Each debt's starting balance goes in its history
    await PaymentRecord.insertMany(
      recurring.filter(payment => payment.debt).map(payment => balanceSetRecord(payment, null)),
      { session }
    );

    if (payday) {
      await new Payday({ ...payday, budget: budget._id }).save({ session });
    }

    return { budget, success: true };
  });
};

const updateBudget = async (
  _: unknown,
  { id, input }: { id: string; input: UpdateBudgetInput },
  req: Request
) => {
  checkAuth(req);
  const budget = await checkBudgetAccess(id, req);

  const { monthlyIncome, nonWorkingDay } = parseInput(budgetInput, input);
  if (monthlyIncome === undefined && !nonWorkingDay) {
    throw BUDGET_UPDATE_FAILED();
  }

  if (monthlyIncome !== undefined) budget.monthlyIncome = monthlyIncome;
  // Applies straight away: the dates still to go out move, while records keep the dates they had
  if (nonWorkingDay) budget.nonWorkingDay = nonWorkingDay;

  budget.increment();
  await budget.save();

  return { budget, success: true };
};

// Payday: sets the confirmed balance and starts the new cycle. Last cycle's records are closed: they
// stay as history but can't be undone, as the confirmed balance already allows for them. Paid
// one-offs are cleared away. Recording the payday stops the prompt showing again for it.
//
// Recurring payments with dates left over from last cycle get what the user said happened: PAID
// records them as paid and SKIPPED as skipped (both closed, and moved on to their first date from
// payday), while DUE, or not saying, leaves them overdue. Payments due from payday to today that
// have already gone out are recorded as paid in the new cycle. Neither changes the balance, since
// the confirmed one already has them taken off, but a debt still goes down.
const startPaydayCycle = async (
  _: unknown,
  { input }: { input: StartPaydayCycleInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, payday, paidIntoBalance, accountBalances, leftOver, alreadyPaid } = parseInput(
    paydayCycle,
    input
  );
  await checkBudgetAccess(budgetId, req);

  // Fetched before the transaction opens, so a slow gov.uk can't hold it open
  const holidays = await bankHolidaysFor(
    (await Payday.findOne({ budget: budgetId }))?.bankHolidayRegion
  );

  return withTransaction(async session => {
    const budget = await budgetOrThrow(budgetId, session);

    const cycleStart = new Date(payday);
    const today = ukDay();
    // A payday is started once, in order: not before it has come, nor when it (or a later one) is
    // already started, as the balances here would replace newer ones
    if (cycleStart > today) throw PAYDAY_IN_FUTURE();
    if (budget.cycleStartedOn && cycleStart <= budget.cycleStartedOn) {
      throw PAYDAY_ALREADY_STARTED();
    }
    const payments = await RecurringPayment.find({ budget: budgetId, ...IN_USE }).session(session);
    // Whether a date fell before payday, or has gone out by today, is decided by when it goes out
    const moves = movesWith(budget, holidays);
    const outcomes = new Map(
      leftOver.map(({ recurringPaymentId, outcome }) => [recurringPaymentId, outcome])
    );
    const goneOut = new Set(alreadyPaid?.recurringPaymentIds ?? []);
    for (const id of [...outcomes.keys(), ...goneOut]) {
      if (!payments.some(payment => payment.id === id)) {
        throw RECURRING_PAYMENT_NOT_FOUND(id);
      }
    }

    // Done with once the cycle has ended. Anything already dealt with from payday on belongs to
    // the new cycle, so it stays open and can still be undone. A date counts by the day it goes
    // out, as everywhere else here: a weekend date that goes out on payday is in the new cycle.
    const moveFor = new Map(payments.map(payment => [payment.id, moveOf(payment, moves)]));
    const open = await PaymentRecord.find({ budget: budgetId, open: true })
      .select({ dates: 1, recurringPayment: 1 })
      .session(session);
    const finished = open
      .filter(
        record =>
          !record.dates.some(date => {
            const move = record.recurringPayment && moveFor.get(String(record.recurringPayment));
            return (move ? goesOutOn(date, move) : date) >= cycleStart;
          })
      )
      .map(record => record._id);
    await PaymentRecord.updateMany(
      { _id: { $in: finished } },
      { $set: { open: false } },
      { session }
    );
    await OneOffPayment.deleteMany({
      budget: budgetId,
      paidAt: { $ne: null },
      dueDate: { $lt: cycleStart }
    }).session(session);

    const writes = new Writes(session, budgetId);
    await writes.load();
    // Sequential: operations within a transaction session can't run in parallel
    for (const payment of payments) {
      let changed = false;
      const outcome = outcomes.get(payment.id);
      const move = moveOf(payment, moves);
      const next = payment.nextDueDate;
      if (
        next &&
        goesOutOn(next, move) < cycleStart &&
        outcome &&
        outcome !== LeftOverOutcome.DUE
      ) {
        const dates = datesOutBefore(payment, { from: next, until: cycleStart, move });
        changed =
          outcome === LeftOverOutcome.PAID
            ? await recordAlreadyPaid(payment, { dates, writes, open: false })
            : await handle(payment, PaymentRecordKind.SKIPPED, dates, writes, {
                balanceChange: 0,
                open: false
              });
      }
      // Gone out since payday: its dates up to today, once it's in the new cycle
      const after = payment.nextDueDate;
      if (goneOut.has(payment.id) && after && goesOutOn(after, move) >= cycleStart) {
        const dates = datesOutBefore(payment, { from: after, until: addDays(today, 1), move });
        if (await recordAlreadyPaid(payment, { dates, writes, open: true })) changed = true;
      }
      if (!changed) continue;
      payment.increment();
      writes.save(payment);
    }

    const oneOffIds = alreadyPaid?.oneOffPaymentIds ?? [];
    const oneOff = await oneOffsInBudget(oneOffIds, { budgetId, writes });
    for (const id of oneOffIds) {
      const payment = oneOff(id);
      if (payment.paidAt) continue;
      await payOneOff(payment, { balanceChange: 0, writes });
    }
    await writes.flush();

    // The balances the user confirmed go on last, over anything moved into accounts above
    const paidInto = await paidIntoAccountOf(budgetId, session);
    const balances = [
      { accountId: paidInto.id, balance: paidIntoBalance },
      ...(accountBalances ?? [])
    ];
    await setBalances(budgetId, { balances, session });

    budget.cycleStartedOn = cycleStart;
    budget.increment();
    await budget.save({ session });

    return { budget, success: true };
  });
};

// What paying a payment does to the bank balance: money out comes off, money in goes on
const balanceChange = (payment: { amount: number; type: string }) =>
  payment.type === PaymentType.INCOME ? payment.amount : -payment.amount;

type AccountId = Types.ObjectId | null | undefined;

// What a change does to a balance: on the payment's own account, or on the one a record says it
// went on (none: the one pay lands in)
type BalanceEffect = number | { amount: number; account: AccountId };

/* What moves the budget's payments off weekends and bank holidays */
const movesOf = async (budget: BudgetDocument) =>
  budgetMoves(budget, await Payday.findOne({ budget: budget._id }));

/* Moves an account's balance; none means the one pay lands in */
const moveOn = async (
  writes: Writes,
  { account, amount }: { account: AccountId; amount: number }
) => {
  if (!amount) return;
  await writes.move(writes.accountFor(account), amount);
};

/*
 * Pays, skips or undoes some of a budget's recurring payments in one transaction. `change`
 * updates a payment, writing or removing its records through `writes`, and returns what it does
 * to the balance, or null when it leaves the payment alone. The payments and accounts are read
 * once, changed in memory and written together at the end, so the number of database calls
 * doesn't grow with the number of payments. The budget has to be the signed-in user's.
 */
const changeRecurringPayments = (
  { budgetId, req }: { budgetId: string; req: Request },
  recurringPaymentIds: string[],
  change: (payment: RecurringPaymentDocument, writes: Writes) => Promise<BalanceEffect | null>,
  // Further work in the same transaction, moving balances itself; returns the one-offs it looked at
  more?: (writes: Writes) => Promise<OneOffPaymentDocument[]>
) =>
  withTransaction(async session => {
    const budget = await checkBudgetAccess(budgetId, req, session);
    const writes = new Writes(session, budgetId);
    await writes.load();
    const found = await RecurringPayment.find({
      _id: { $in: recurringPaymentIds },
      budget: budgetId,
      ...IN_USE
    }).session(session);
    const payments = new Map(found.map(payment => [payment.id, payment]));

    // In order, so a payment that's wrong stops the rest as it did when each was done in turn
    for (const id of recurringPaymentIds) {
      const payment = payments.get(id.toLowerCase());
      if (!payment) {
        throw RECURRING_PAYMENT_NOT_FOUND(id);
      }
      const effect = await change(payment, writes);
      if (effect === null) continue;
      const { amount, account } =
        typeof effect === 'number' ? { amount: effect, account: payment.account } : effect;
      await moveOn(writes, { account, amount });
      payment.increment();
      writes.save(payment);
    }

    const changedOneOffPayments = more ? await more(writes) : [];

    budget.increment();
    await budget.save({ session });
    await writes.flush();

    // The payments the request named come back too, so the app can update just those
    return {
      budget,
      success: true,
      changedRecurringPayments: [...payments.values()],
      changedOneOffPayments
    };
  });

/*
 * Records some of a payment's dates as paid or skipped, moving it on to the date after the last.
 * Returns false when there's nothing to record.
 */
const handle = async (
  payment: RecurringPaymentDocument,
  kind: typeof PaymentRecordKind.PAID | typeof PaymentRecordKind.SKIPPED,
  dates: Date[],
  writes: Writes,
  paid: {
    balanceChange: number;
    // The account balanceChange went on
    account?: Types.ObjectId;
    debt?: RecordDebt;
    transfer?: RecordTransfer;
    open?: boolean;
  } = { balanceChange: 0 }
) => {
  if (!dates.length) return false;
  writes.add(
    new PaymentRecord({
      budget: payment.budget,
      recurringPayment: payment._id,
      payment: snapshotOf(payment),
      kind,
      dates,
      ...paid
    })
  );
  payment.nextDueDate = nextOccurrence(payment, addDays(dates[dates.length - 1], 1));
  // A debt paid to nothing has no more payments to make; undoing brings its date back
  if (kind === PaymentRecordKind.PAID && payment.debt && paid.debt?.balanceAfter === 0) {
    payment.nextDueDate = null;
  }
  return true;
};

/*
 * Records dates as paid that the confirmed payday balance already allows for: nothing comes off the
 * balance, but a debt still has the interest to each date added and the payment taken off, in
 * order. Returns false when there's nothing to record.
 */
const recordAlreadyPaid = async (
  payment: RecurringPaymentDocument,
  { dates, writes, open }: { dates: Date[]; writes: Writes; open: boolean }
) => {
  const { paid, ...debt } = payment.debt && dates.length ? payDebtOn(payment, dates) : {};
  const transfer = await payInto(payment, { times: dates.length, writes });
  return handle(payment, PaymentRecordKind.PAID, dates, writes, {
    balanceChange: 0,
    debt: paid === undefined ? undefined : (debt as RecordDebt),
    transfer,
    open
  });
};

/*
 * A payment into savings adds its amount there for each date paid, and says so for its record, so
 * undoing takes exactly that back off
 */
const payInto = async (
  payment: RecurringPaymentDocument,
  { times, writes }: { times: number; writes: Writes }
): Promise<RecordTransfer | undefined> => {
  if (!payment.paysInto || !times) return undefined;
  const amount = roundPence(payment.amount * times);
  await writes.move(payment.paysInto, amount);
  return { account: payment.paysInto, amount };
};

/* The budget's one-offs with these ids, read once; one that isn't there is not found */
const oneOffsInBudget = async (
  ids: string[],
  { budgetId, writes }: { budgetId: string; writes: Writes }
) => {
  const found = ids.length
    ? await OneOffPayment.find({ _id: { $in: ids }, budget: budgetId }).session(writes.session)
    : [];
  const byId = new Map(found.map(payment => [payment.id, payment]));
  return (id: string) => {
    const payment = byId.get(id.toLowerCase());
    if (!payment) {
      throw PAYMENT_NOT_FOUND(id);
    }
    return payment;
  };
};

/*
 * Marks a one-off paid on its due date, or today, and records what that did to the balance: on
 * `account`, or none when nothing came off
 */
const payOneOff = async (
  payment: OneOffPaymentDocument,
  {
    balanceChange,
    account,
    writes
  }: { balanceChange: number; account?: Types.ObjectId; writes: Writes }
) => {
  writes.add(
    new PaymentRecord({
      budget: payment.budget,
      oneOffPayment: payment._id,
      payment: snapshotOf(payment),
      kind: PaymentRecordKind.PAID,
      dates: [payment.dueDate ?? ukDay()],
      balanceChange,
      account
    })
  );
  payment.paidAt = new Date();
  payment.increment();
  writes.save(payment);
};

/* The recurring payments to pay or skip, each once, with the date the app is paying or skipping */
const datesSent = (recurringPayments: readonly PayRecurringPaymentInput[] | null | undefined) => {
  const dates = new Map<string, Date>();
  for (const { recurringPaymentId, nextDueDate } of recurringPayments ?? []) {
    if (!dates.has(recurringPaymentId)) dates.set(recurringPaymentId, fromIsoDay(nextDueDate));
  }
  return dates;
};

/*
 * The payment's next date, if it's still the one the app sent to pay or skip. Null once it has
 * ended, or once that date has been paid or skipped, perhaps by this same request sent before. A
 * later date than the next one means the app's out of date and the earlier one isn't dealt with.
 */
const stillNext = (next: Date | null | undefined, sent: Date | undefined): Date | null => {
  if (!sent || !next || next > sent) return null;
  if (next < sent) throw PAYMENT_DATE_CHANGED();
  return next;
};

// Paying payments from the dashboard, as the bank balance sees it. A recurring payment has the
// date the app showed paid and moves on to the one after; sending it again changes nothing, as
// that date's no longer next. A one-off is marked paid and stays until payday, so paying it can be
// undone.
const markPaymentsPaid = async (
  _: unknown,
  { input }: { input: MarkPaymentsPaidInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, oneOffPaymentIds, recurringPayments } = parseInput(markPaid, input);
  const dates = datesSent(recurringPayments);

  return changeRecurringPayments(
    { budgetId, req },
    [...dates.keys()],
    async (payment, writes) => {
      const next = stillNext(payment.nextDueDate, dates.get(payment.id));
      if (!next) return null;
      // A debt has the interest up to its date added, even when it's marked paid late, then the
      // payment taken off
      const { paid, ...debt } = payment.debt ? payDebtOn(payment, [next]) : {};
      // The last payment of a debt takes only what's owed, interest included
      const change = paid === undefined ? balanceChange(payment) : paid ? -paid : 0;
      const account = writes.accountFor(payment.account);
      const transfer = await payInto(payment, { times: 1, writes });
      await handle(payment, PaymentRecordKind.PAID, [next], writes, {
        balanceChange: change,
        account,
        debt: paid === undefined ? undefined : (debt as RecordDebt),
        transfer
      });
      return { amount: change, account };
    },
    async writes => {
      const ids = [...new Set(oneOffPaymentIds)];
      const oneOff = await oneOffsInBudget(ids, { budgetId, writes });
      for (const id of ids) {
        const payment = oneOff(id);
        // Already paid: nothing more comes off
        if (payment.paidAt) continue;
        const change = balanceChange(payment);
        const account = writes.accountFor(payment.account);
        await payOneOff(payment, { balanceChange: change, account, writes });
        await moveOn(writes, { account, amount: change });
      }
      return ids.map(oneOff);
    }
  );
};

// Undoes the pay or skip the app names on each recurring payment, its latest this cycle, bringing
// its dates back, and makes paid one-offs unpaid. Naming it means sending the undo again changes
// nothing, and an app that missed a later pay or skip can't undo that one instead. The record
// goes, and whatever paying did to the bank balance and a debt is put back exactly, even if the
// payment has changed since.
const markPaymentsUnpaid = async (
  _: unknown,
  { input }: { input: MarkPaymentsUnpaidInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, recurringPayments, oneOffPaymentIds } = parseInput(markUnpaid, input);
  // The record to undo on each payment, each payment once
  const toUndo = new Map<string, string>();
  for (const { recurringPaymentId, recordId } of recurringPayments) {
    if (!toUndo.has(recurringPaymentId)) toUndo.set(recurringPaymentId, recordId);
  }

  return changeRecurringPayments(
    { budgetId, req },
    [...toUndo.keys()],
    async (payment, writes) => {
      // The open pays and skips of each payment, read once for all of them
      const openOf = await writes.once('open', () =>
        openRecords({ recurringPayment: { $in: [...toUndo.keys()] } }, writes.session)
      );
      const open = cycleRecords(openOf.get(payment.id));
      const latest = open.at(-1);
      const recordId = toUndo.get(payment.id);
      // Already undone, perhaps by this same request sent before, or closed by payday
      if (!latest || !open.some(record => record.id === recordId)) return null;
      // A later pay or skip since the app read it: undoing that instead isn't what was asked
      if (latest.id !== recordId) throw PAYMENT_DATE_CHANGED();
      if (payment.debt && latest.debt) await checkLatestDebtChange(latest, writes.session);
      writes.remove(latest);
      payment.nextDueDate = latest.dates[0];
      if (payment.debt && latest.debt) {
        payment.debt.balance = roundPence(payment.debt.balance + latest.debt.reduction);
        // The interest it added goes back to building up. Records from before it was counted each
        // day don't say, so it carries on from where it is.
        if (latest.debt.accruedBefore != null) {
          payment.debt.accrued = latest.debt.accruedBefore;
          payment.debt.accruedTo = latest.debt.accruedToBefore ?? null;
        }
      }
      if (latest.transfer) {
        await writes.move(latest.transfer.account, -latest.transfer.amount);
      }
      return { amount: -latest.balanceChange, account: latest.account };
    },
    async writes => {
      const ids = [...new Set(oneOffPaymentIds ?? [])];
      if (!ids.length) return [];
      const oneOff = await oneOffsInBudget(ids, { budgetId, writes });
      const records = await PaymentRecord.find({
        oneOffPayment: { $in: ids },
        open: true,
        kind: PaymentRecordKind.PAID
      }).session(writes.session);
      for (const id of ids) {
        const payment = oneOff(id);
        const record = records.find(found => String(found.oneOffPayment) === payment.id);
        if (!record) continue;
        writes.remove(record);
        payment.paidAt = null;
        payment.increment();
        writes.save(payment);
        await moveOn(writes, { account: record.account, amount: -record.balanceChange });
      }
      return ids.map(oneOff);
    }
  );
};

// Leaves payments' dates unpaid without touching the balance: the next date, or every date before
// `until` (usually the next payday) to skip the rest of a cycle at once.
const skipRecurringPayments = async (
  _: unknown,
  { input }: { input: SkipRecurringPaymentsInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, recurringPayments, until } = parseInput(skipRecurring, input);
  const dates = datesSent(recurringPayments);
  // Skipping the rest of a cycle takes the dates that go out before payday
  const moves = until ? await movesOf(await checkBudgetAccess(budgetId, req)) : null;

  return changeRecurringPayments({ budgetId, req }, [...dates.keys()], async (payment, writes) => {
    const next = stillNext(payment.nextDueDate, dates.get(payment.id));
    if (!next) return null;
    const skipping =
      until && moves
        ? datesOutBefore(payment, {
            from: next,
            until: new Date(until),
            move: moveOf(payment, moves)
          })
        : [next];
    return (await handle(payment, PaymentRecordKind.SKIPPED, skipping, writes)) ? 0 : null;
  });
};

// Pays extra off a debt today, on top of its usual payments. It's money out of the bank like any
// payment, and comes straight off what's left to pay.
const logDebtOverpayment = async (
  _: unknown,
  { input }: { input: LogDebtOverpaymentInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, recurringPaymentId, amount, balance } = parseInput(debtOverpayment, input);

  let recordId: string | undefined;
  const result = await changeRecurringPayments(
    { budgetId, req },
    [recurringPaymentId],
    async (payment, writes) => {
      if (!payment.debt) {
        throw DEBT_NOT_TRACKED(recurringPaymentId);
      }
      // Changed since the app read it, by this same request the first time it was sent, say
      if (balance !== payment.debt.balance) {
        throw DEBT_BALANCE_CHANGED();
      }
      if (amount > payment.debt.balance) {
        throw OVERPAYMENT_TOO_LARGE();
      }
      // Interest so far was on the balance before
      accrueDebt(payment);
      // An older debt with no starting balance keeps what it owed before this
      payment.debt.startingBalance ??= payment.debt.balance;
      payment.debt.balance = roundPence(payment.debt.balance - amount);
      const account = writes.accountFor(payment.account);
      const record = new PaymentRecord({
        budget: payment.budget,
        recurringPayment: payment._id,
        payment: snapshotOf(payment),
        kind: PaymentRecordKind.OVERPAYMENT,
        dates: [ukDay()],
        balanceChange: -amount,
        account,
        debt: { interest: 0, reduction: amount, balanceAfter: payment.debt.balance }
      });
      writes.add(record);
      recordId = String(record._id);
      return { amount: -amount, account };
    }
  );
  return { ...result, recordId };
};

// Takes back an overpayment from this cycle: the record goes, and the amount goes back on the debt
// and the bank balance
const undoDebtOverpayment = async (
  _: unknown,
  { input }: { input: UndoDebtOverpaymentInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, recordId } = parseInput(undoOverpayment, input);
  await checkBudgetAccess(budgetId, req);

  const record = await PaymentRecord.findOne({
    _id: recordId,
    budget: budgetId,
    kind: PaymentRecordKind.OVERPAYMENT
  });
  if (!record || !record.recurringPayment) {
    throw PAYMENT_RECORD_NOT_FOUND(recordId);
  }
  if (!record.open) {
    throw PAYMENT_RECORD_CLOSED();
  }

  return changeRecurringPayments(
    { budgetId, req },
    [String(record.recurringPayment)],
    async (payment, writes) => {
      const removed = await PaymentRecord.deleteOne({
        _id: record._id,
        open: true
      }).session(writes.session);
      if (removed.deletedCount !== 1) {
        throw PAYMENT_RECORD_NOT_FOUND(recordId);
      }
      // Nothing else is allowed to have changed the debt since, or this is rolled back
      if (record.debt) await checkLatestDebtChange(record, writes.session);
      if (payment.debt && record.debt) {
        // Interest so far was on the balance without it
        accrueDebt(payment);
        payment.debt.balance = roundPence(payment.debt.balance + record.debt.reduction);
      }
      return { amount: -record.balanceChange, account: record.account };
    }
  );
};

const byAmount = { amount: 1 } as const;

// The accounts are read once for a budget in a response, for both `accounts` and `bankBalance`
const accountReads = new WeakMap<BudgetDocument, ReturnType<typeof accountsOf>>();
const accountsOfBudget = (budget: BudgetDocument) => {
  let read = accountReads.get(budget);
  if (!read) {
    read = accountsOf(budget._id);
    accountReads.set(budget, read);
  }
  return read;
};

// What's on a budget is only loaded when a query asks for it. Each returns exec()'s promise
// rather than the query itself: Apollo calls then() more than once, and a query runs on each call.
const budgetFields = {
  user: (budget: BudgetDocument) => User.findById(budget.user).exec(),
  accounts: (budget: BudgetDocument) => accountsOfBudget(budget),
  bankBalance: async (budget: BudgetDocument) => countedTotal(await accountsOfBudget(budget)),
  oneOffPayments: (budget: BudgetDocument) =>
    OneOffPayment.find({ budget: budget._id }).sort(byAmount).exec(),
  // With this cycle's records loaded alongside, for their thisCycle field
  recurringPayments: async (budget: BudgetDocument) => {
    const [payments, open] = await Promise.all([
      RecurringPayment.find({ budget: budget._id, ...IN_USE })
        .sort(byAmount)
        .exec(),
      openRecords({ budget: budget._id, recurringPayment: { $ne: null } })
    ]);
    return withOpenRecords(payments, open);
  },
  notes: (budget: BudgetDocument) => Note.find({ budget: budget._id }).exec(),
  payday: (budget: BudgetDocument) => Payday.findOne({ budget: budget._id }).exec()
};

// What the payment mutations say they changed; other mutations changed none by name
type Changed = {
  changedRecurringPayments?: RecurringPaymentDocument[];
  changedOneOffPayments?: unknown[];
};
const changedFields = {
  // With this cycle's records loaded in one go, as for the budget's own list
  changedRecurringPayments: async ({ changedRecurringPayments = [] }: Changed) => {
    if (!changedRecurringPayments.length) return [];
    const ids = changedRecurringPayments.map(payment => payment._id);
    return withOpenRecords(
      changedRecurringPayments,
      await openRecords({ recurringPayment: { $in: ids } })
    );
  },
  changedOneOffPayments: (response: Changed) => response.changedOneOffPayments ?? []
};

// Export the resolvers
export const budgetResolvers = {
  Query: {
    budget: findBudget
  },
  Mutation: {
    createBudget,
    updateBudget,
    startPaydayCycle,
    markPaymentsPaid,
    markPaymentsUnpaid,
    skipRecurringPayments,
    logDebtOverpayment,
    undoDebtOverpayment
  },
  Budget: budgetFields,
  BudgetResponse: changedFields,
  LogDebtOverpaymentResponse: {
    changedRecurringPayments: changedFields.changedRecurringPayments
  }
};
