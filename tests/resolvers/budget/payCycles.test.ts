import mongoose, { Types } from 'mongoose';
import {
  clearDatabase,
  createUserWithBudget,
  errorCode,
  gql,
  payingNext,
  setupTestApp,
  teardownTestApp,
  type Variables
} from '../../helpers';
import { Budget } from '../../../models/budget/Budget';
import { PaymentRecord } from '../../../models/payment/PaymentRecord';
import { toIsoDay } from '../../../utils/dates';
import { onDay } from '../../helpers/today';

jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const PAY_CYCLES = `query ($limit: Int) {
  budget {
    payCycles(limit: $limit) {
      start end recordedFrom
      payments {
        kind recurringPaymentId name category type date amount estimated frequency account paysInto
      }
    }
  }
}`;
const START = `mutation ($input: StartPaydayCycleInput!) { startPaydayCycle(input: $input) { success } }`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { success } }`;
const ONE_OFF = `mutation ($input: CreateOneOffPaymentInput!) {
  createOneOffPayment(input: $input) { oneOffPayment { id } }
}`;
const EDIT_ONE_OFF = `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
  updateOneOffPayment(id: $id, input: $input) { success }
}`;
const PAYDAY = { frequency: 'MONTHLY', type: 'LAST_DAY' };

interface Cycle {
  start: string;
  end: string | null;
  recordedFrom: string | null;
  payments: Variables[];
}

// The pay cycles on a day, the last working day of each month being payday
const cyclesOn = async (day: string, token: string, limit?: number): Promise<Cycle[]> => {
  const body = await onDay(day, () => gql(PAY_CYCLES, { limit }, token));
  expect(body.errors).toBeUndefined();
  return body.data.budget.payCycles;
};

const userOn = (day: string, budget: Variables = {}) =>
  onDay(day, () => createUserWithBudget({ budget: { payday: PAYDAY, ...budget } }));

const monthly = (name: string, firstPaymentDate: string, extra: Variables = {}) => ({
  name,
  amount: 100,
  category: 'BILLS',
  frequency: 'MONTHLY',
  type: 'EXPENSE',
  firstPaymentDate,
  ...extra
});

const recurringOf = async (token: string) =>
  (await gql(`query { budget { recurringPayments { id name } accounts { id name } } }`, {}, token))
    .data.budget as Record<'recurringPayments' | 'accounts', { id: string; name: string }[]>;

// A record as the database has it, made and marked paid on the days given
const record = (budgetId: string, { paidOn, ...fields }: Variables & { paidOn?: string }) => {
  const dates = (fields.dates as string[]).map(date => new Date(date));
  return PaymentRecord.collection.insertOne({
    budget: new Types.ObjectId(budgetId),
    recurringPayment: null,
    oneOffPayment: new Types.ObjectId(),
    payment: { name: 'Tesco', category: 'GROCERIES', type: 'EXPENSE' },
    kind: 'PAID',
    balanceChange: 0,
    account: null,
    open: false,
    createdAt: paidOn ? new Date(`${paidOn}T12:00:00Z`) : dates.at(-1),
    ...fields,
    dates
  });
};

const pay = async (token: string, budgetId: string, ids: string[]) =>
  gql(
    PAID,
    {
      input: { budgetId, recurringPayments: await payingNext(ids), oneOffPaymentIds: [] }
    },
    token
  );

const startPayday = (token: string, budgetId: string, payday: string) =>
  onDay(payday, () =>
    gql(START, { input: { budgetId, payday, paidIntoBalance: 1000, leftOver: [] } }, token)
  );

const keptStarts = async (budgetId: string) =>
  (await Budget.findById(budgetId))?.cycleStarts.map(toIsoDay);

describe('the pay cycles', () => {
  it('go back to the one history starts in, newest first', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-02-10'], amount: 20 });
    await record(budgetId, { dates: ['2026-04-01'], amount: 30 });

    const cycles = await cyclesOn('2026-04-10', token);

    expect(
      cycles.map(({ payments, ...cycle }) => ({ ...cycle, paid: payments.map(p => p.amount) }))
    ).toEqual([
      { start: '2026-03-31', end: null, recordedFrom: null, paid: [30] },
      { start: '2026-02-27', end: '2026-03-30', recordedFrom: null, paid: [] },
      { start: '2026-01-30', end: '2026-02-26', recordedFrom: '2026-02-10', paid: [20] }
    ]);
  });

  it('are only the current one before anything is paid', async () => {
    const { token } = await userOn('2026-01-05');
    expect(await cyclesOn('2026-01-10', token)).toEqual([
      { start: '2025-12-31', end: null, recordedFrom: null, payments: [] }
    ]);
  });

  it('stop at the limit, without saying history starts there', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });
    await record(budgetId, { dates: ['2026-03-10'], amount: 30 });

    const cycles = await cyclesOn('2026-04-10', token, 2);

    expect(cycles.map(cycle => cycle.start)).toEqual(['2026-03-31', '2026-02-27']);
    expect(cycles.map(cycle => cycle.recordedFrom)).toEqual([null, null]);
  });

  it('are refused signed out, for another budget and with a bad limit', async () => {
    const { budgetId } = await userOn('2026-01-05');
    const { token } = await userOn('2026-01-05');
    expect(errorCode(await gql(PAY_CYCLES))).toBe('UNAUTHENTICATED');
    const someoneElses = await gql(
      `query ($id: ID) { budget(id: $id) { payCycles { start } } }`,
      { id: budgetId },
      token
    );
    expect(errorCode(someoneElses)).toBe('FORBIDDEN');
    for (const limit of [0, -1, 37]) {
      expect(errorCode(await gql(PAY_CYCLES, { limit }, token))).toBe('BAD_USER_INPUT');
    }
  });

  it('only have the payments of the budget asked for', async () => {
    const { budgetId } = await userOn('2026-01-05');
    const { token } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });
    expect((await cyclesOn('2026-01-12', token))[0].payments).toEqual([]);
  });
});

describe('the payments in a pay cycle', () => {
  it('keep one-offs cleared away at payday', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    const input = {
      budgetId,
      name: 'Hotel',
      amount: 220,
      dueDate: '2026-01-10',
      type: 'EXPENSE',
      category: 'HOLIDAYS',
      paid: true,
      changeBalance: false
    };
    await onDay('2026-01-10', () => gql(ONE_OFF, { input }, token));
    await startPayday(token, budgetId, '2026-01-30');
    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(0);

    const [current, last] = await cyclesOn('2026-02-02', token);

    expect(current.payments).toEqual([]);
    expect(last.payments).toEqual([
      expect.objectContaining({
        kind: 'PAID',
        name: 'Hotel',
        category: 'HOLIDAYS',
        date: '2026-01-10',
        amount: 220,
        estimated: false,
        recurringPaymentId: null,
        frequency: null
      })
    ]);
  });

  it('count on the day they went out, moved off a weekend, or when marked paid if earlier', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      // Sat 28 Feb goes out on Mon 2 Mar, in the cycle after the one Fri 27 Feb starts
      recurringPayments: [monthly('Rent', '2026-01-28')]
    });
    const [rent] = (await recurringOf(token)).recurringPayments;
    const recurringPayment = new Types.ObjectId(rent.id);
    await record(budgetId, { recurringPayment, dates: ['2026-02-28'], paidOn: '2026-03-05' });
    await record(budgetId, { recurringPayment, dates: ['2026-04-02'], paidOn: '2026-03-28' });

    const cycles = await cyclesOn('2026-04-10', token);

    expect(cycles.map(({ start, payments }) => [start, payments.map(p => p.date)])).toEqual([
      ['2026-03-31', []],
      ['2026-02-27', ['2026-03-28', '2026-03-02']]
    ]);
  });

  it('split a record covering several dates into one payment for each', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, {
      dates: ['2026-01-26', '2026-02-02', '2026-02-09'],
      amount: 100
    });

    const cycles = await cyclesOn('2026-02-10', token);

    expect(cycles.map(({ payments }) => payments.map(p => [p.date, p.amount]))).toEqual([
      [
        ['2026-02-09', 33.34],
        ['2026-02-02', 33.33]
      ],
      [['2026-01-26', 33.33]]
    ]);
  });

  it('work out amounts from before they were kept', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      recurringPayments: [monthly('Rent', '2026-01-28', { amount: 650 })]
    });
    const [rent] = (await recurringOf(token)).recurringPayments;
    const recurringPayment = new Types.ObjectId(rent.id);
    const old = (name: string, fields: Variables) =>
      record(budgetId, {
        dates: ['2026-01-12'],
        payment: { name, category: 'BILLS', type: 'EXPENSE' },
        ...fields
      });
    await old('Balance', { balanceChange: -12.5 });
    await old('Savings', { transfer: { account: new Types.ObjectId(), amount: 50 } });
    await old('Loan', { debt: { interest: 4.2, reduction: 95.8, balanceAfter: 900 } });
    await old('Rent', { recurringPayment });
    await old('Lost', {});

    const [{ payments }] = await cyclesOn('2026-01-20', token);

    const found = Object.fromEntries(payments.map(p => [p.name, [p.amount, p.estimated]]));
    expect(found).toEqual({
      Balance: [12.5, false],
      Savings: [50, false],
      Loan: [100, false],
      Rent: [650, true],
      Lost: [null, false]
    });
  });

  it('leave out skips and balance changes, and keep a deleted payment’s', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      recurringPayments: [monthly('Rent', '2026-01-08')]
    });
    const [rent] = (await recurringOf(token)).recurringPayments;
    await onDay('2026-01-08', () => pay(token, budgetId, [rent.id]));
    await record(budgetId, { kind: 'SKIPPED', dates: ['2026-01-09'] });
    await record(budgetId, { kind: 'BALANCE_SET', dates: ['2026-01-09'] });
    await gql(
      `mutation ($ids: [ID!]!) { batchDeleteRecurringPayments(ids: $ids) { success } }`,
      { ids: [rent.id] },
      token
    );

    const [{ payments }] = await cyclesOn('2026-01-20', token);

    expect(payments).toEqual([
      expect.objectContaining({ recurringPaymentId: rent.id, amount: 100, frequency: 'MONTHLY' })
    ]);
  });

  it('say which accounts the money went out of and into, even when no balance changed', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      accounts: [
        { key: 'isa', name: 'ISA', kind: 'SAVINGS', balance: 0 },
        { key: 'hol', name: 'Holiday', kind: 'SPENDING', balance: 300, counts: false }
      ],
      recurringPayments: [monthly('Top-up', '2026-01-08', { paysInto: 'isa' })]
    });
    const { accounts, recurringPayments } = await recurringOf(token);
    const idOf = (name: string) => accounts.find(account => account.name === name)?.id;
    const input = {
      budgetId,
      name: 'Hotel',
      amount: 60,
      dueDate: '2026-01-10',
      type: 'EXPENSE',
      category: 'HOLIDAYS',
      paid: true,
      changeBalance: false
    };
    const added = await gql(ONE_OFF, { input }, token);
    const { id } = added.data.createOneOffPayment.oneOffPayment;
    const hotelAccount = async () =>
      (await cyclesOn('2026-01-20', token))[0].payments.find(p => p.name === 'Hotel')?.account;
    expect(await hotelAccount()).toBe(idOf('Current account'));
    await gql(EDIT_ONE_OFF, { id, input: { account: idOf('Holiday') } }, token);
    expect(await hotelAccount()).toBe(idOf('Holiday'));
    await startPayday(token, budgetId, '2026-01-30');
    await onDay('2026-02-09', () => pay(token, budgetId, [recurringPayments[0].id]));

    const [current, last] = await cyclesOn('2026-02-10', token);

    expect(last.payments.find(p => p.name === 'Hotel')?.account).toBe(idOf('Holiday'));
    expect([...current.payments, ...last.payments].find(p => p.name === 'Top-up')).toMatchObject({
      paysInto: idOf('ISA'),
      amount: 100
    });
  });
});

describe('keeping when pay cycles started', () => {
  it('keeps them from the first payment, with any payday missed, and never twice', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });
    expect(await keptStarts(budgetId)).toEqual([]);

    await startPayday(token, budgetId, '2026-01-30');
    expect(await keptStarts(budgetId)).toEqual(['2025-12-31', '2026-01-30']);

    // Not opened for February's or March's payday
    await startPayday(token, budgetId, '2026-04-30');
    const all = ['2025-12-31', '2026-01-30', '2026-02-27', '2026-03-31', '2026-04-30'];
    expect(await keptStarts(budgetId)).toEqual(all);

    expect(errorCode(await startPayday(token, budgetId, '2026-04-30'))).toBe(
      'PAYDAY_ALREADY_STARTED'
    );
    expect(await keptStarts(budgetId)).toEqual(all);
  });

  it('leaves past cycles alone when the payday schedule changes', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });
    await startPayday(token, budgetId, '2026-01-30');
    await mongoose.model('Payday').updateOne(
      { budget: budgetId },
      {
        type: 'SET_DAY',
        dayOfMonth: 15,
        scheduleChange: { on: '2026-02-02', lastPayday: '2026-01-30' }
      }
    );

    // 15 Feb is a Sunday
    expect((await cyclesOn('2026-02-20', token)).map(cycle => cycle.start)).toEqual([
      '2026-02-13',
      '2026-01-30',
      '2025-12-31'
    ]);
  });
});
