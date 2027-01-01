import { Types } from 'mongoose';
import { Account } from '../../models/account/Account';
import { AccountRecord } from '../../models/account/AccountRecord';
import { Budget } from '../../models/budget/Budget';
import { OneOffPayment } from '../../models/payment/OneOffPayment';
import { PaymentRecord } from '../../models/payment/PaymentRecord';
import { RecurringPayment } from '../../models/payment/RecurringPayment';
import { clearDatabase, setupTestApp, teardownTestApp } from '../helpers';

// A sum that forgot to round: 0.1 + 0.2 is 0.30000000000000004 in floating point
const UNROUNDED = 0.1 + 0.2;
// Added to a bigger amount, a stray fraction of a penny
const STRAY = 0.304;

const budget = new Types.ObjectId();

// What the database holds, read past Mongoose
const stored = async (
  model: { collection: { findOne: (f: object) => Promise<unknown> } },
  id: unknown
) => model.collection.findOne({ _id: id }) as Promise<Record<string, any>>;

beforeAll(setupTestApp);
afterAll(teardownTestApp);
afterEach(clearDatabase);

describe('money fields are saved as whole pence', () => {
  it('rounds account balances and interest added', async () => {
    const account = await Account.create({
      budget,
      name: 'Savings',
      kind: 'SAVINGS',
      counts: false,
      balance: 100 + STRAY,
      balanceUpdatedAt: new Date(),
      interest: {
        rate: 4,
        accrued: 0.123456,
        added: [{ date: new Date(), amount: UNROUNDED, balanceAfter: 1.005 + STRAY }]
      }
    });
    const raw = await stored(Account, account._id);
    expect(raw.balance).toBe(100.3);
    expect(raw.interest.added[0]).toMatchObject({ amount: 0.3, balanceAfter: 1.31 });
    // Interest still building up keeps its fractions of a penny
    expect(raw.interest.accrued).toBe(0.123456);
  });

  it('rounds a balance changed with updateMany', async () => {
    const account = await Account.create({
      budget,
      name: 'Current',
      kind: 'SPENDING',
      counts: true,
      balance: 1,
      balanceUpdatedAt: new Date()
    });
    await Account.updateMany({ _id: account._id }, { $set: { balance: 5 + STRAY } });
    expect((await stored(Account, account._id)).balance).toBe(5.3);
  });

  it('rounds payments, debts and income, and leaves a cleared starting balance as null', async () => {
    const payment = await RecurringPayment.create({
      name: 'Card',
      category: 'FINANCES',
      type: 'EXPENSE',
      frequency: 'MONTHLY',
      firstPaymentDate: new Date('2026-12-20'),
      budget,
      amount: 10 + STRAY,
      debt: { balance: 200 + STRAY, startingBalance: 250 + STRAY, apr: 20, accrued: 0.0001 }
    });
    const raw = await stored(RecurringPayment, payment._id);
    expect(raw.amount).toBe(10.3);
    expect(raw.debt).toMatchObject({ balance: 200.3, startingBalance: 250.3, accrued: 0.0001 });
    await RecurringPayment.updateMany(
      { _id: payment._id },
      { $set: { 'debt.startingBalance': null } }
    );
    expect((await stored(RecurringPayment, payment._id)).debt.startingBalance).toBeNull();

    const oneOff = await OneOffPayment.create({
      name: 'Gift',
      category: 'FINANCES',
      type: 'EXPENSE',
      budget,
      amount: 2 + STRAY
    });
    expect((await stored(OneOffPayment, oneOff._id)).amount).toBe(2.3);

    const saved = await Budget.create({
      user: new Types.ObjectId(),
      monthlyIncome: 2500 + STRAY
    });
    expect((await stored(Budget, saved._id)).monthlyIncome).toBe(2500.3);
  });

  it('rounds records written with insertMany', async () => {
    const [record] = await PaymentRecord.insertMany([
      {
        budget,
        payment: { name: 'Card', amount: 10, category: 'FINANCES', type: 'EXPENSE' },
        kind: 'PAID',
        dates: [new Date()],
        amount: UNROUNDED,
        balanceChange: -UNROUNDED,
        debt: {
          interest: UNROUNDED,
          reduction: 9.7 + 0.004,
          balanceAfter: 190 + STRAY,
          accruedBefore: 0.0001
        },
        transfer: { account: new Types.ObjectId(), amount: UNROUNDED }
      }
    ]);
    const raw = await stored(PaymentRecord, record._id);
    expect(raw.amount).toBe(0.3);
    expect(raw.balanceChange).toBe(-0.3);
    expect(raw.debt).toMatchObject({
      interest: 0.3,
      reduction: 9.7,
      balanceAfter: 190.3,
      accruedBefore: 0.0001
    });
    expect(raw.transfer.amount).toBe(0.3);

    const [change] = await AccountRecord.insertMany([
      {
        budget,
        account: new Types.ObjectId(),
        kind: 'BALANCE_SET',
        date: new Date(),
        change: UNROUNDED,
        balanceAfter: 1 + STRAY
      }
    ]);
    expect(await stored(AccountRecord, change._id)).toMatchObject({
      change: 0.3,
      balanceAfter: 1.3
    });
  });
});
