import type { ClientSession, Document, Model, Types } from 'mongoose';
import { Account } from '../../models/account/Account';
import type { OneOffPaymentDocument } from '../../models/payment/OneOffPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import { PaymentRecordKind } from '../../constants/payment/paymentRecordKind';
import { PaymentType } from '../../constants/payment/paymentType';
import { PAID_INTO_ACCOUNT_MISSING, roundPence, ukDay } from '../../utils';
import { addInterestDue } from '../account/accountResolvers';
import { snapshotOf } from './paymentRecordResolvers';

type AccountId = Types.ObjectId | string | null | undefined;
type AccountDocument = InstanceType<typeof Account>;
type RecordDocument = InstanceType<typeof PaymentRecord>;

/*
 * Where paying, skipping, undoing and starting a payday put what they change: a payment's new
 * dates, its records, and the balances it moves. They're held until `flush`, which makes one call
 * for each kind of document: the budget's accounts are read once, balances change in memory, and
 * records are inserted together. All in the transaction's session, so it still commits or rolls
 * back as one. Make a new one for each attempt of a transaction, as the retry reads everything again.
 */
export class Writes {
  private accounts = new Map<string, AccountDocument | null>();
  private paidInto: AccountDocument | null = null;
  private records: RecordDocument[] = [];
  private changed = new Map<Model<never>, Document[]>();
  private removed: Types.ObjectId[] = [];
  private memo = new Map<string, unknown>();

  constructor(
    readonly session: ClientSession,
    private readonly budget: Types.ObjectId | string
  ) {}

  /* Reads the budget's accounts, once */
  async load() {
    const accounts = await Account.find({ budget: this.budget }).session(this.session);
    for (const account of accounts) {
      this.accounts.set(account.id, account);
      if (account.paidInto) this.paidInto = account;
    }
  }

  /*
   * Whatever `read` finds, read once however many times it's asked for. Kept here rather than in
   * the caller, so a transaction that's tried again reads it again with its new writes
   */
  async once<T>(key: string, read: () => Promise<T>): Promise<T> {
    if (!this.memo.has(key)) this.memo.set(key, await read());
    return this.memo.get(key) as T;
  }

  /* The account a payment goes out of or into: the one it names while it's still in the budget, else where pay lands */
  accountFor(account: AccountId) {
    const named = account ? this.accounts.get(String(account)) : null;
    if (named && String(named.budget) === String(this.budget)) return named._id;
    if (!this.paidInto) throw PAID_INTO_ACCOUNT_MISSING();
    return this.paidInto._id;
  }

  /* A payment record to create */
  add = (record: RecordDocument) => {
    this.records.push(record);
  };

  /* A changed document to save */
  save = (document: Document) => {
    const model = document.constructor as Model<never>;
    this.changed.set(model, [...(this.changed.get(model) ?? []), document]);
  };

  /* A record to delete */
  remove = (record: RecordDocument) => {
    this.removed.push(record._id);
  };

  /*
   * Moves an account's balance by an amount: a payment out of or into it. The interest that's come
   * due goes on first. The balance wasn't typed in, so how old it is stays as it was. An account
   * deleted since is left alone.
   */
  move = async (account: AccountId, amount: number) => {
    if (!amount || !account) return;
    const key = String(account);
    if (!this.accounts.has(key)) {
      this.accounts.set(key, await Account.findById(account).session(this.session));
    }
    const found = this.accounts.get(key);
    if (!found) return;
    await addInterestDue(found, this.session);
    found.balance = roundPence(found.balance + amount);
    this.save(found);
  };

  async flush() {
    for (const [model, documents] of this.changed) {
      await model.bulkSave([...new Set(documents)] as never[], { session: this.session });
    }
    if (this.removed.length) {
      await PaymentRecord.deleteMany({ _id: { $in: this.removed } }).session(this.session);
    }
    if (this.records.length) {
      await PaymentRecord.insertMany(this.records, { session: this.session });
    }
  }
}

/* What paying a payment does to the bank balance: money out comes off, money in goes on */
export const balanceChange = (payment: { amount: number; type: string }) =>
  payment.type === PaymentType.INCOME ? payment.amount : -payment.amount;

/*
 * Marks a one-off paid on its due date, or today, taking it off its account. Without
 * `changeBalance` the balance already allows for it, so the account is left alone.
 */
export const payOneOff = async (
  payment: OneOffPaymentDocument,
  { changeBalance, writes }: { changeBalance: boolean; writes: Writes }
) => {
  const change = changeBalance ? balanceChange(payment) : 0;
  const account = changeBalance ? writes.accountFor(payment.account) : undefined;
  writes.add(
    new PaymentRecord({
      budget: payment.budget,
      oneOffPayment: payment._id,
      payment: snapshotOf(payment),
      kind: PaymentRecordKind.PAID,
      dates: [payment.dueDate ?? ukDay()],
      balanceChange: change,
      account
    })
  );
  payment.paidAt = new Date();
  payment.balanceChange = change;
  payment.increment();
  writes.save(payment);
  await writes.move(account, change);
};
