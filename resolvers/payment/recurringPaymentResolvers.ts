import type { Request } from 'express';
import type { Types } from 'mongoose';
import { PaymentType } from '../../constants/payment/paymentType';
import { NoteRepeat } from '../../constants/note/noteRepeat';
import { RATE_ENDS_USUAL_DAYS } from '../../constants/reminder';
import { checkAuth, checkBudgetAccess, holdBudget } from '../../middleware/isAuth';
import { IN_USE, RecurringPayment } from '../../models/payment/RecurringPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import { Note } from '../../models/note/Note';
import type {
  CreateRecurringPaymentInput,
  UpdateRecurringPaymentInput
} from '../../types/payment/recurringPaymentTypes';
import {
  RECURRING_PAYMENT_NOT_FOUND,
  RECURRING_PAYMENTS_NOT_FOUND,
  RECURRING_PAYMENT_UPDATE_FAILED,
  RECURRING_PAYMENT_DELETE_FAILED,
  ownDocumentOrThrow,
  withTransaction,
  validateUniqueName,
  saveWithUniqueName,
  parseInput,
  batchIds,
  newRecurring,
  recurringInput,
  updatedRecurring,
  withBalanceDate,
  accrueDebt
} from '../../utils';
import {
  accountFields,
  accountsOf,
  checkPaymentAccounts,
  expenseAccountOf
} from '../account/accountResolvers';
import { balanceSetRecord, latestOpenRecord } from './paymentRecordResolvers';

const findRecurringPayment = async (_: unknown, { id }: { id: string }, req: Request) => {
  checkAuth(req);
  return ownDocumentOrThrow(RecurringPayment, {
    id,
    req,
    notFound: RECURRING_PAYMENT_NOT_FOUND,
    filter: IN_USE
  });
};

const createRecurringPayment = async (
  _: unknown,
  { input }: { input: CreateRecurringPaymentInput },
  req: Request
) => {
  checkAuth(req);
  const { budgetId, ...payment } = parseInput(newRecurring, input);

  return withTransaction(async session => {
    await holdBudget(budgetId, req, session);
    // Check if payment with same name exists
    await validateUniqueName(payment.name, { budgetId, session });
    const accounts = await accountsOf(budgetId, session);
    checkPaymentAccounts(payment, accounts);
    // An expense that doesn't say which account it goes out of is recorded on where pay lands, once
    // there's more than one to spend from
    const account =
      payment.account ?? (payment.type === PaymentType.EXPENSE ? expenseAccountOf(accounts) : null);

    const createdPayment = await saveWithUniqueName(
      new RecurringPayment({
        ...payment,
        account,
        debt: withBalanceDate(payment.debt),
        budget: budgetId
      }),
      session
    );
    if (createdPayment.debt) await balanceSetRecord(createdPayment, null).save({ session });

    return { recurringPayment: createdPayment, success: true };
  });
};

const updateRecurringPayment = async (
  _: unknown,
  { id, input }: { id: string; input: UpdateRecurringPaymentInput },
  req: Request
) => {
  checkAuth(req);
  const payment = await ownDocumentOrThrow(RecurringPayment, {
    id,
    req,
    notFound: RECURRING_PAYMENT_NOT_FOUND,
    filter: IN_USE
  });
  input = parseInput(recurringInput, input);

  if (Object.keys(input).length === 0) {
    throw RECURRING_PAYMENT_UPDATE_FAILED();
  }

  // A debt update that leaves its rate end out keeps it, as the app's balance changes do
  if (input.debt && input.debt.rateEndsOn === undefined) {
    input.debt = {
      ...input.debt,
      rateEndsOn: payment.debt?.rateEndsOn?.toISOString().slice(0, 10) ?? null
    };
  }
  // Three months before is only for a rate ending, so it goes back to the usual timing with it
  const rateEndsAfter =
    input.debt === undefined ? payment.debt?.rateEndsOn : input.debt?.rateEndsOn;
  if (
    input.renewalReminder === undefined &&
    !rateEndsAfter &&
    payment.renewalReminder?.days === RATE_ENDS_USUAL_DAYS
  ) {
    input.renewalReminder = { off: false, days: null };
  }

  // The renewal rules span fields the update may leave alone, so they're checked on the result
  parseInput(updatedRecurring, { ...payment.toObject(), ...input });
  // As do the rules for its accounts: becoming income or a debt stops it moving money to another
  // account, and accounts it's newly given are checked
  const after = { ...payment.toObject(), ...input };
  if (
    input.paysInto === undefined &&
    after.paysInto &&
    (after.type !== PaymentType.EXPENSE || after.debt)
  ) {
    input.paysInto = null;
    after.paysInto = null;
  }
  const accountsChange =
    input.account !== undefined || !!input.paysInto || input.type !== undefined;
  const unnamed = after.type === PaymentType.EXPENSE && !after.account;
  const accounts = accountsChange || unnamed ? await accountsOf(payment.budget) : [];
  if (accountsChange) checkPaymentAccounts(after, accounts);
  // As when it's added: an expense left without an account is recorded on where pay lands, once
  // there's more than one to spend from
  if (unnamed) {
    const account = expenseAccountOf(accounts);
    if (account) input.account = String(account);
  }

  // An ended payment whose end moves carries on after the latest date it had dealt with
  if (input.lastPaymentDate !== undefined && !payment.nextDueDate) {
    payment.$locals.latestHandled = (await latestOpenRecord(payment._id))?.dates.at(-1);
  }

  return withTransaction(async session => {
    if (input.name) {
      await holdBudget(payment.budget, req, session);
      await validateUniqueName(input.name, {
        budgetId: payment.budget,
        session,
        excludeId: payment._id
      });
    }

    // A debt's balance only gets a new date, and a record, when it's actually set to something
    // else. null stops tracking it; its records stay as the payment's history.
    const { debt, ...fields } = input;
    const previous = payment.debt ? payment.debt.balance : null;
    const balanceSet = debt != null && previous !== debt.balance;
    if (debt === null) {
      payment.set('debt', undefined);
    } else if (debt) {
      // A new APR carries on from what's built up at the old one
      if (!balanceSet) accrueDebt(payment);
      payment.set(
        'debt',
        balanceSet
          ? // A debt that never had a starting balance starts from the one it had before this
            withBalanceDate({
              ...debt,
              startingBalance: debt.startingBalance ?? previous ?? debt.balance
            })
          : {
              ...debt,
              balanceUpdatedAt: payment.debt?.balanceUpdatedAt,
              accrued: payment.debt?.accrued ?? 0,
              accruedTo: payment.debt?.accruedTo ?? null
            }
      );
    }

    // save() rather than findOneAndUpdate, so the model works out the new due date when the
    // schedule changes, and closes the old schedule's records
    Object.assign(payment, fields).increment();
    await saveWithUniqueName(payment, session);
    if (balanceSet) await balanceSetRecord(payment, previous).save({ session });

    return { recurringPayment: payment, success: true };
  });
};

const batchDeleteRecurringPayments = async (_: unknown, args: { ids: string[] }, req: Request) => {
  checkAuth(req);
  const { ids } = parseInput(batchIds, args);

  return withTransaction(async session => {
    // Verify all payments exist and belong to the user's budgets
    const payments = await RecurringPayment.find({ _id: { $in: ids }, ...IN_USE }).session(session);
    if (payments.length !== ids.length) {
      throw RECURRING_PAYMENTS_NOT_FOUND(ids);
    }
    for (const budget of new Set(payments.map(payment => String(payment.budget)))) {
      await checkBudgetAccess(budget, req);
    }

    // A payment with records is archived rather than deleted, so what it did to the balances, and
    // the history that adds up to them, stays. It's left out of everything else from then on. One
    // with no records has nothing to keep and is deleted.
    const withRecords = new Set(
      (
        await PaymentRecord.distinct('recurringPayment', {
          recurringPayment: { $in: ids }
        }).session(session)
      ).map(String)
    );
    const keep = payments.filter(payment => withRecords.has(String(payment._id)));
    const remove = payments.filter(payment => !withRecords.has(String(payment._id)));
    const archived = await RecurringPayment.updateMany(
      { _id: { $in: keep.map(payment => payment._id) }, ...IN_USE },
      { $set: { archivedAt: new Date() } }
    ).session(session);
    // Its records are history from now on: nothing can be undone on a payment that's gone
    await PaymentRecord.updateMany(
      { recurringPayment: { $in: keep.map(payment => payment._id) }, open: true },
      { $set: { open: false } }
    ).session(session);
    const removed = await RecurringPayment.deleteMany({
      _id: { $in: remove.map(payment => payment._id) }
    }).session(session);
    if (archived.modifiedCount + removed.deletedCount !== ids.length) {
      throw RECURRING_PAYMENT_DELETE_FAILED();
    }
    // Notes about it stay, no longer linked; one that followed its dates keeps the next one, once.
    // The query names the budget so it uses the notes' budget index rather than reading every note
    const nextDates = new Map(payments.map(payment => [payment.id, payment.nextDueDate ?? null]));
    const changedNotes = await Note.find({
      budget: { $in: payments.map(payment => payment.budget) },
      payment: { $in: ids }
    }).session(session);
    for (const note of changedNotes) {
      if (note.repeat === NoteRepeat.WITH_PAYMENT) {
        note.repeat = NoteRepeat.NONE;
        note.date = nextDates.get(String(note.payment));
      }
      note.payment = null;
    }
    await Note.bulkSave(changedNotes, { session });

    return { success: true, deletedCount: ids.length, ids, changedNotes };
  });
};

export const recurringPaymentResolvers = {
  Query: {
    recurringPayment: findRecurringPayment
  },
  RecurringPayment: {
    ...accountFields,
    paysInto: (payment: { paysInto?: Types.ObjectId | null }) =>
      payment.paysInto ? String(payment.paysInto) : null
  },
  PaymentRecordTransfer: {
    account: (transfer: { account: Types.ObjectId }) => String(transfer.account)
  },
  Mutation: {
    createRecurringPayment,
    updateRecurringPayment,
    batchDeleteRecurringPayments
  }
};
