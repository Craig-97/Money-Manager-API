import mongoose, { Schema, Types, type HydratedDocument } from 'mongoose';
import { PaymentFrequency, PaymentCategory } from '../../constants/payment';
import { PaymentType } from '../../constants/payment/paymentType';
import { NonWorkingDay } from '../../constants/payment/nonWorkingDay';
import { addDays, nextOccurrence, ukDay } from '../../utils/dates';
import { NAME_COLLATION } from '../../constants/payment/nameCollation';
import { enumValues } from '../../utils/helpers/enumHelpers';
import { PaymentRecord } from './PaymentRecord';
import { toPence } from '../../utils/helpers/moneyHelpers';
import {
  reminderTimingSchema,
  USUAL_TIMING,
  type ReminderTiming
} from '../reminder/reminderTiming';

// A loan or card being paid off by this payment. The balance is what's left to pay, kept up to
// date as payments are marked paid and corrected from a statement.
export interface Debt {
  balance: number;
  // What was borrowed, for how much has been paid off; optional as people don't always know it
  startingBalance?: number | null;
  // Yearly interest rate as a percentage, e.g. 24.9
  apr: number;
  // When the balance was last set by hand
  balanceUpdatedAt?: Date | null;
  // Interest built up since the last payment, unrounded, and the first day not yet counted in it.
  // It's added when the next payment is marked paid. No date yet means it counts from the last
  // payment, which a balance typed in is after, or when the balance was set before the first.
  accrued?: number;
  accruedTo?: Date | null;
  // When a fixed or offer rate ends, like a mortgage fix or a 0% card. Its reminder is the
  // payment's renewalReminder, as a debt never has a renewal date.
  rateEndsOn?: Date | null;
}

export interface RecurringPayment {
  name: string;
  amount: number;
  budget: Types.ObjectId;
  category: PaymentCategory;
  frequency: PaymentFrequency;
  type: PaymentType;
  firstPaymentDate: Date;
  lastPaymentDate?: Date;
  // The next date still to pay or skip; null once its last payment has passed
  nextDueDate?: Date | null;
  // When a policy or contract renews. The payments carry on past it; it's a prompt to check the
  // price. Yearly payments renew with each payment, so they never have one.
  renewalDate?: Date | null;
  // When the reminder before each due date goes off
  dueReminder: ReminderTiming;
  // When the reminder before it renews goes off. A yearly payment counts back from each payment.
  // A debt has no renewal, so for it this is when the reminder before its rate ends goes off.
  renewalReminder: ReminderTiming;
  // Set when the payment is paying off a debt; only ever on an expense
  debt?: Debt | null;
  // The account it goes out of, or an income goes into. None means the one pay lands in.
  account?: Types.ObjectId | null;
  // Another of the budget's accounts it moves money into, like a standing order: marking it paid
  // adds the amount there. Only ever on an expense, and never on a debt.
  paysInto?: Types.ObjectId | null;
  // When a date on a weekend or bank holiday goes out; null follows the budget's choice. Its dates
  // stay as the schedule gives them, and are moved wherever they're compared with a payday or today.
  nonWorkingDay?: NonWorkingDay | null;
  // A logo shown in place of its letter, as a link to an image
  iconUrl?: string | null;
  // Set when it was deleted but has records: kept so they still add up, and left out of everything
  // else. None (or missing, on older payments) means it's in use.
  archivedAt?: Date | null;
}

const debtSchema = new Schema<Debt>(
  {
    balance: { type: Number, required: true, min: 0, set: toPence },
    startingBalance: { type: Number, default: null, min: 0, set: toPence },
    apr: { type: Number, required: true, min: 0, max: 100 },
    balanceUpdatedAt: { type: Date, default: null },
    accrued: { type: Number, default: 0 },
    accruedTo: { type: Date, default: null },
    rateEndsOn: { type: Date, default: null }
  },
  { _id: false }
);

const recurringPaymentSchema = new Schema<RecurringPayment>({
  name: {
    type: String,
    required: true,
    trim: true
  },
  amount: {
    type: Number,
    required: true,
    min: 0,
    set: toPence
  },
  budget: {
    type: Schema.Types.ObjectId,
    ref: 'Budget',
    required: [true, 'Budget ID required']
  },
  category: {
    type: String,
    required: true,
    enum: enumValues(PaymentCategory)
  },
  frequency: {
    type: String,
    required: true,
    enum: enumValues(PaymentFrequency)
  },
  type: {
    type: String,
    enum: enumValues(PaymentType),
    required: true
  },
  firstPaymentDate: {
    type: Date,
    required: true
  },
  lastPaymentDate: {
    type: Date
  },
  nextDueDate: {
    type: Date,
    default: null
  },
  renewalDate: {
    type: Date,
    default: null
  },
  dueReminder: {
    type: reminderTimingSchema,
    default: () => ({ ...USUAL_TIMING })
  },
  renewalReminder: {
    type: reminderTimingSchema,
    default: () => ({ ...USUAL_TIMING })
  },
  debt: {
    type: debtSchema,
    default: undefined
  },
  account: { type: Schema.Types.ObjectId, ref: 'Account', default: null },
  paysInto: { type: Schema.Types.ObjectId, ref: 'Account', default: null },
  nonWorkingDay: { type: String, enum: enumValues(NonWorkingDay), default: null },
  iconUrl: { type: String, default: null },
  archivedAt: { type: Date, default: null }
});

/*
 * A new payment, or one whose schedule changed, is due on its next date from today with nothing
 * paid or skipped, as the old dates no longer apply: its open records are closed after saving, and
 * stay as history. Updates go through save() so this runs for them too.
 *
 * When only the end moves, what's been paid or skipped still stands. If the payment had ended, the
 * caller puts its latest dealt-with date in $locals.latestHandled to carry on after it.
 */
recurringPaymentSchema.pre('validate', function () {
  // A new debt without a starting balance starts from the balance it's given, so what's paid off
  // later can be told from it
  if (this.isNew && this.debt && this.debt.startingBalance == null) {
    this.debt.startingBalance = this.debt.balance;
  }
  if (this.isNew || this.isModified('firstPaymentDate') || this.isModified('frequency')) {
    this.nextDueDate = nextOccurrence(this, ukDay());
    if (!this.isNew) this.$locals.closeRecords = true;
    return;
  }
  if (!this.isModified('lastPaymentDate')) return;

  const latest = this.$locals.latestHandled as Date | undefined;
  const from = this.nextDueDate ?? (latest ? addDays(latest, 1) : ukDay());
  this.nextDueDate = nextOccurrence(this, from);
});

recurringPaymentSchema.post('save', async function () {
  if (!this.$locals.closeRecords) return;
  this.$locals.closeRecords = false;
  await PaymentRecord.updateMany(
    { recurringPayment: this._id, open: true },
    { $set: { open: false } }
  ).session(this.$session() ?? null);
});

// Used for finding a budget's recurring payments, in use ones or all of them
recurringPaymentSchema.index({ budget: 1, archivedAt: 1 });

// What every read of the payments in use filters on. null also matches payments from before this
// field, which don't have it.
export const IN_USE = { archivedAt: null } as const;

// Two payments in a budget can't share a name, whatever the case. archivedAt is in the key so a
// payment that was deleted but kept for its history (archived, with a date) doesn't hold its name:
// payments in use have no date, so they still can't clash, and a new one can reuse an archived
// one's name. It makes no difference until payments can be archived.
recurringPaymentSchema.index(
  { budget: 1, name: 1, archivedAt: 1 },
  { unique: true, collation: NAME_COLLATION, name: 'budget_name_unique' }
);

export const RecurringPayment = mongoose.model<RecurringPayment>(
  'RecurringPayment',
  recurringPaymentSchema
);

export type RecurringPaymentDocument = HydratedDocument<RecurringPayment>;
