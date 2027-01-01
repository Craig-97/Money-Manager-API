import mongoose, { Schema, Types } from 'mongoose';
import { PaymentRecordKind } from '../../constants/payment/paymentRecordKind';
import { PaymentType } from '../../constants/payment/paymentType';
import { enumValues } from '../../utils/helpers/enumHelpers';
import { toPence } from '../../utils/helpers/moneyHelpers';

// What a payment was when the record was made, so the record still reads right after the payment
// is renamed, or a paid one-off is cleared away at payday
interface PaymentSnapshot {
  name: string;
  category: string;
  type: PaymentType;
}

// What a record did to a debt
export interface RecordDebt {
  // Interest added for the period, estimated from the APR (0 for overpayments and balance changes)
  interest: number;
  // How much less is owed afterwards; negative when the balance went up
  reduction: number;
  balanceAfter: number;
  // The interest built up before, so undoing puts it back as it was
  accruedBefore?: number | null;
  accruedToBefore?: Date | null;
}

// Money a record moved into one of the budget's other accounts: a payment into savings
export interface RecordTransfer {
  account: Types.ObjectId;
  amount: number;
}

/*
 * Something that happened to a payment: a date paid or skipped, an overpayment, or a debt's balance
 * set by hand. These are the history, and the open ones are the current cycle: what the dashboard
 * shows as paid or skipped, and what can be undone. Undoing deletes the record, so a mistake leaves
 * nothing behind. Payday closes the cycle's records, and they stay as history.
 */
export interface PaymentRecord {
  budget: Types.ObjectId;
  recurringPayment?: Types.ObjectId | null;
  oneOffPayment?: Types.ObjectId | null;
  payment: PaymentSnapshot;
  kind: PaymentRecordKind;
  // The due dates it covers; today for an overpayment or a balance change
  dates: Date[];
  // How much was paid over those dates, in or out, even when the balance already allowed for it.
  // None on skips and balance changes, and on some records from before this was kept.
  amount?: number | null;
  // What it did to the bank balance: negative for money out, 0 when it left it alone
  balanceChange: number;
  // The account balanceChange went on, so undoing puts it back there even if the payment has moved
  // accounts since. None on records from before accounts: those went on the one pay lands in. One
  // that left the balance alone still says which account it's about.
  account?: Types.ObjectId | null;
  // Set when that account is deleted, if it was kept out of free to spend, so what it paid still
  // isn't counted as spent
  keptOut?: boolean;
  debt?: RecordDebt | null;
  // What it added to the account the payment pays into, so undoing takes exactly that back off
  transfer?: RecordTransfer | null;
  // Still in the current cycle, so it can be undone. Payday, or a change to the payment's
  // schedule, closes it.
  open: boolean;
  createdAt: Date;
}

const snapshotSchema = new Schema<PaymentSnapshot>(
  {
    name: { type: String, required: true },
    category: { type: String, required: true },
    type: { type: String, enum: enumValues(PaymentType), required: true }
  },
  { _id: false }
);

const recordDebtSchema = new Schema<RecordDebt>(
  {
    interest: { type: Number, required: true, set: toPence },
    reduction: { type: Number, required: true, set: toPence },
    balanceAfter: { type: Number, required: true, set: toPence },
    accruedBefore: { type: Number, default: null },
    accruedToBefore: { type: Date, default: null }
  },
  { _id: false }
);

const recordTransferSchema = new Schema<RecordTransfer>(
  {
    account: { type: Schema.Types.ObjectId, ref: 'Account', required: true },
    amount: { type: Number, required: true, set: toPence }
  },
  { _id: false }
);

const paymentRecordSchema = new Schema<PaymentRecord>(
  {
    budget: { type: Schema.Types.ObjectId, ref: 'Budget', required: true },
    recurringPayment: { type: Schema.Types.ObjectId, ref: 'RecurringPayment', default: null },
    oneOffPayment: { type: Schema.Types.ObjectId, ref: 'OneOffPayment', default: null },
    payment: { type: snapshotSchema, required: true },
    kind: { type: String, enum: enumValues(PaymentRecordKind), required: true },
    dates: { type: [Date], required: true },
    amount: { type: Number, default: null, set: toPence },
    balanceChange: { type: Number, required: true, set: toPence },
    account: { type: Schema.Types.ObjectId, ref: 'Account', default: null },
    keptOut: { type: Boolean, default: undefined },
    debt: { type: recordDebtSchema, default: undefined },
    transfer: { type: recordTransferSchema, default: undefined },
    open: { type: Boolean, default: true }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// What was paid in each pay cycle, and where a budget's history starts
paymentRecordSchema.index({ budget: 1, dates: 1 });
// A cycle's records, for the dashboard and payday
paymentRecordSchema.index({ budget: 1, open: 1 });
// A payment's history and its latest record, newest first
paymentRecordSchema.index({ recurringPayment: 1, createdAt: -1 });
paymentRecordSchema.index({ oneOffPayment: 1 });
// An account's history: what it paid, and what was paid into it, newest first
paymentRecordSchema.index({ budget: 1, account: 1, createdAt: -1, _id: -1 });
paymentRecordSchema.index({ budget: 1, 'transfer.account': 1, createdAt: -1, _id: -1 });

export const PaymentRecord = mongoose.model<PaymentRecord>('PaymentRecord', paymentRecordSchema);
