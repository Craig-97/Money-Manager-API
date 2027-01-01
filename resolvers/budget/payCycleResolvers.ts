import type { Request } from 'express';
import type { ClientSession, Types } from 'mongoose';
import { PaymentRecordKind } from '../../constants/payment/paymentRecordKind';
import type { PaymentCategory } from '../../constants/payment/paymentCategory';
import type { PaymentFrequency } from '../../constants/payment/paymentFrequency';
import { PaymentType } from '../../constants/payment/paymentType';
import { checkAuth, checkBudgetAccess } from '../../middleware/isAuth';
import type { BudgetDocument } from '../../models/budget/Budget';
import { OneOffPayment } from '../../models/payment/OneOffPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import { RecurringPayment } from '../../models/payment/RecurringPayment';
import { Payday } from '../../models/payday/Payday';
import {
  MAX_MOVE_DAYS,
  MAX_PAY_CYCLES,
  bankHolidaysFor,
  goesOutOn,
  moveOf,
  movesWith,
  payCycleStarts
} from '../../utils/payday';
import {
  PAYMENT_RECORD_NOT_FOUND,
  addDays,
  paidCategoryArgs,
  parseInput,
  payCyclesArgs,
  roundPence,
  ukDay,
  withTransaction
} from '../../utils';

// A payment as it was paid on one day
interface PaidPayment {
  id: string;
  kind: PaymentRecordKind;
  recurringPaymentId: string | null;
  name: string;
  category: PaymentCategory;
  type: PaymentType;
  date: Date;
  amount: number | null;
  estimated: boolean;
  frequency: PaymentFrequency | null;
  iconUrl: string | null;
  account: string | null;
  keptOut: boolean;
  paysInto: string | null;
}

// What counts as paid; skips and balance changes move no money
const PAID_KINDS = [PaymentRecordKind.PAID, PaymentRecordKind.OVERPAYMENT];

/*
 * The day of the first payment there's a record of: its date, or the day it was marked paid when
 * that was earlier. A payment can be paid well ahead, so the two are looked for separately.
 */
export const firstDayPaid = async (budget: Types.ObjectId, session?: ClientSession) => {
  const paid = { budget, kind: { $in: PAID_KINDS } };
  const earliest = (by: 'dates' | 'createdAt') =>
    PaymentRecord.findOne(paid)
      .sort({ [by]: 1 })
      .select({ dates: 1, createdAt: 1 })
      .session(session ?? null)
      .lean()
      .exec();
  const due = await earliest('dates');
  const marked = await earliest('createdAt');
  return due && marked ? new Date(Math.min(+due.dates[0], +ukDay(marked.createdAt))) : null;
};

const idOf = (id: Types.ObjectId | null | undefined) => (id ? String(id) : null);
const keyed = <T extends { _id: Types.ObjectId }>(documents: T[]) =>
  new Map(documents.map(document => [String(document._id), document]));

const readRecords = (budget: BudgetDocument, since: Date) =>
  PaymentRecord.find({
    budget: budget._id,
    kind: { $in: PAID_KINDS },
    dates: { $gte: since }
  })
    .select({ open: 0, budget: 0 })
    .lean()
    .exec();
type PaidRecord = Awaited<ReturnType<typeof readRecords>>[number];

/*
 * How much a record paid. Records from before amounts were kept say so by what they did: money
 * that moved into another account, came off a debt or left the balance. Null when none did.
 */
const amountPaid = ({ amount, transfer, debt, balanceChange }: PaidRecord) => {
  if (amount != null) return amount;
  if (transfer) return transfer.amount;
  if (debt) return roundPence(debt.interest + debt.reduction);
  return balanceChange ? Math.abs(balanceChange) : null;
};

/* An amount shared over a number of dates, in whole pence that add back up to it */
const split = (amount: number, count: number) => {
  const each = Math.floor(Math.round(amount * 100) / count) / 100;
  return Array.from({ length: count }, (_, index) =>
    index === count - 1 ? roundPence(amount - each * (count - 1)) : each
  );
};

/*
 * Everything in the records, each date of each one as a payment of its own on the day it went out:
 * its date, moved off weekends and bank holidays the way the payment is, or the day it was marked
 * paid when that was earlier.
 */
const readPayments = async (
  budget: BudgetDocument,
  { since, moves }: { since: Date; moves: ReturnType<typeof movesWith> }
): Promise<PaidPayment[]> => {
  const records = await readRecords(budget, since);
  const ids = (field: 'recurringPayment' | 'oneOffPayment') => [
    ...new Set(records.flatMap(record => idOf(record[field]) ?? []))
  ];
  // Archived payments too: what they paid stays. One-offs are only there until payday.
  const [recurring, oneOffs] = await Promise.all([
    RecurringPayment.find({ _id: { $in: ids('recurringPayment') }, budget: budget._id })
      .select({
        amount: 1,
        frequency: 1,
        iconUrl: 1,
        account: 1,
        nonWorkingDay: 1,
        category: 1,
        type: 1
      })
      .lean()
      .exec()
      .then(keyed),
    OneOffPayment.find({ _id: { $in: ids('oneOffPayment') }, budget: budget._id })
      .select({ iconUrl: 1, account: 1, category: 1, type: 1 })
      .lean()
      .exec()
      .then(keyed)
  ]);

  return records
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .flatMap(record => {
      const payment = recurring.get(String(record.recurringPayment));
      const live = payment ?? oneOffs.get(String(record.oneOffPayment));
      const paid = amountPaid(record);
      const amounts = paid === null ? null : split(paid, record.dates.length);
      const markedPaid = ukDay(record.createdAt);
      const moved = payment && record.kind === PaymentRecordKind.PAID;
      return record.dates.map((due, index) => {
        const goesOut = moved ? goesOutOn(due, moveOf(payment, moves)) : due;
        return {
          id: `${record._id}:${index}`,
          kind: record.kind,
          recurringPaymentId: idOf(record.recurringPayment),
          name: record.payment.name,
          category: (live?.type === record.payment.type
            ? live.category
            : record.payment.category) as PaymentCategory,
          type: record.payment.type,
          date: goesOut < markedPaid ? goesOut : markedPaid,
          amount: amounts?.[index] ?? payment?.amount ?? null,
          estimated: !amounts && Boolean(payment),
          frequency: payment?.frequency ?? null,
          iconUrl: live?.iconUrl ?? null,
          account: idOf(record.account ?? live?.account),
          keptOut: Boolean(record.keptOut),
          paysInto: idOf(record.transfer?.account)
        };
      });
    })
    .sort((a, b) => b.date.getTime() - a.date.getTime());
};

/*
 * The budget's pay cycles, newest first, each with what was paid in it, back to the first payment
 * recorded. The current one starts on the last payday there's been, started or not, as on the
 * dashboard.
 */
const payCycles = async (budget: BudgetDocument, args: { limit?: number | null }) => {
  const { limit } = parseInput(payCyclesArgs, args);
  const [payday, first] = await Promise.all([
    Payday.findOne({ budget: budget._id }).lean().exec(),
    firstDayPaid(budget._id)
  ]);
  const holidays = await bankHolidaysFor(payday?.bankHolidayRegion);
  const today = ukDay();
  const firstDay = first ?? today;

  const starts = payCycleStarts({
    kept: budget.cycleStarts,
    payday,
    holidays,
    // A date early in a cycle can go out in the one before
    from: addDays(firstDay, -MAX_MOVE_DAYS),
    to: today
  }).slice(-(limit ?? MAX_PAY_CYCLES));
  const payments = first
    ? await readPayments(budget, {
        since: addDays(starts[0], -MAX_MOVE_DAYS),
        moves: movesWith(budget, holidays)
      })
    : [];

  const cycles = starts.map((start, index) => {
    const next = starts.at(index + 1);
    return {
      start,
      end: next ? addDays(next, -1) : null,
      payments: payments.filter(({ date }) => date >= start && (!next || date < next))
    };
  });
  // History starts with the first payment, so the cycles before it are left out. Cut short by the
  // limit, it started before any of these.
  const startsHere = starts[0] <= firstDay;
  const firstPaid = cycles.findIndex(cycle => cycle.payments.length);
  return cycles
    .slice(startsHere ? firstPaid : 0)
    .map((cycle, index) => ({
      ...cycle,
      recordedFrom: startsHere && index === 0 ? (cycle.payments.at(-1)?.date ?? null) : null
    }))
    .reverse();
};

/*
 * Changes the category of what was paid, in any cycle: on the records, and on the payments they're
 * for, where payCycles reads it from while they're there. A payment that has changed between income
 * and expense since keeps its own category.
 */
const updatePaidCategory = async (
  _: unknown,
  args: { ids: string[]; category: PaymentCategory },
  req: Request
) => {
  checkAuth(req);
  const { ids, category } = parseInput(paidCategoryArgs, args);

  return withTransaction(async session => {
    const budget = await checkBudgetAccess(req.userBudgetId, req, session);
    const records = await PaymentRecord.find({
      _id: { $in: ids },
      budget: budget._id,
      kind: { $in: PAID_KINDS }
    }).session(session);
    if (records.length !== ids.length) {
      const found = new Set(records.map(record => record.id));
      throw PAYMENT_RECORD_NOT_FOUND(ids.find(id => !found.has(id)));
    }

    await PaymentRecord.updateMany(
      { _id: { $in: ids } },
      { $set: { 'payment.category': category } }
    ).session(session);
    const ofType = (type: PaymentType) => records.filter(({ payment }) => payment.type === type);
    const named = (field: 'recurringPayment' | 'oneOffPayment') => ({
      budget: budget._id,
      $or: Object.values(PaymentType).map(type => ({
        type,
        _id: { $in: ofType(type).flatMap(record => record[field] ?? []) }
      }))
    });
    const change = { $set: { category } };
    const recurring = named('recurringPayment');
    const oneOff = named('oneOffPayment');
    await RecurringPayment.updateMany(recurring, change).session(session);
    await OneOffPayment.updateMany(oneOff, change).session(session);

    return {
      budget,
      success: true,
      changedRecurringPayments: await RecurringPayment.find(recurring).session(session),
      changedOneOffPayments: await OneOffPayment.find(oneOff).session(session)
    };
  });
};

export const payCycleResolvers = {
  Budget: { payCycles },
  Mutation: { updatePaidCategory }
};
