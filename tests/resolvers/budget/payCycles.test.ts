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
        id kind recurringPaymentId name category type date amount estimated frequency account paysInto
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
const CHANGE_CATEGORY = `mutation ($ids: [ID!]!, $category: PaymentCategory!) {
  updatePaidCategory(ids: $ids, category: $category) {
    success
    budget { bankBalance }
    changedOneOffPayments { name category }
    changedRecurringPayments { name category }
  }
}`;
const EDIT_RECURRING = `mutation ($id: ID!, $input: UpdateRecurringPaymentInput!) {
  updateRecurringPayment(id: $id, input: $input) { success }
}`;
const DELETE_RECURRING = `mutation ($ids: [ID!]!) {
  batchDeleteRecurringPayments(ids: $ids) { success }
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

describe('changing the category of what was paid', () => {
  const oneOff = (budgetId: string, name: string, extra: Variables = {}) => ({
    budgetId,
    name,
    amount: 2.5,
    dueDate: '2026-01-10',
    type: 'EXPENSE',
    category: 'GENERAL',
    paid: true,
    ...extra
  });
  const change = (ids: string[], category: string, token?: string) =>
    gql(CHANGE_CATEGORY, { ids, category }, token);
  const paidOn = async (day: string, token: string) =>
    (await cyclesOn(day, token)).flatMap(cycle => cycle.payments);
  const idsOf = (payments: Variables[], name: string) =>
    payments.filter(payment => payment.name === name).map(payment => payment.id as string);
  const categories = (payments: Variables[]) =>
    payments.map(({ name, category }) => [name, category]).sort();

  it('changes one-offs from an earlier cycle and this one, and nothing else about them', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    for (const name of ['Parking', 'Chinese']) {
      await onDay('2026-01-10', () => gql(ONE_OFF, { input: oneOff(budgetId, name) }, token));
    }
    await startPayday(token, budgetId, '2026-01-30');
    const input = oneOff(budgetId, 'Parking', { dueDate: '2026-02-02' });
    await onDay('2026-02-02', () => gql(ONE_OFF, { input }, token));
    const before = await paidOn('2026-02-03', token);

    const body = await change(idsOf(before, 'Parking'), 'TRANSPORT', token);

    // The one payday hasn't cleared away follows, and no money moves: £1,000 less the £2.50 paid
    expect(body.data.updatePaidCategory).toEqual({
      success: true,
      budget: { bankBalance: 997.5 },
      changedOneOffPayments: [{ name: 'Parking', category: 'TRANSPORT' }],
      changedRecurringPayments: []
    });
    expect(await paidOn('2026-02-03', token)).toEqual(
      before.map(payment =>
        payment.name === 'Parking' ? { ...payment, category: 'TRANSPORT' } : payment
      )
    );
  });

  it('changes everything a recurring payment has paid, even once it’s deleted', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      recurringPayments: [monthly('Gym', '2026-01-08'), monthly('Rent', '2026-01-09')]
    });
    const [gym, rent] = (await recurringOf(token)).recurringPayments;
    await onDay('2026-01-10', () => pay(token, budgetId, [gym.id, rent.id]));
    await onDay('2026-02-10', () => pay(token, budgetId, [gym.id]));
    const [latest] = idsOf(await paidOn('2026-02-10', token), 'Gym');

    const body = await change([latest], 'PERSONAL_CARE', token);

    expect(body.data.updatePaidCategory.changedRecurringPayments).toEqual([
      { name: 'Gym', category: 'PERSONAL_CARE' }
    ]);
    expect(categories(await paidOn('2026-02-10', token))).toEqual([
      ['Gym', 'PERSONAL_CARE'],
      ['Gym', 'PERSONAL_CARE'],
      ['Rent', 'BILLS']
    ]);

    await gql(DELETE_RECURRING, { ids: [gym.id] }, token);
    expect((await change([latest], 'ENTERTAINMENT', token)).errors).toBeUndefined();
    expect(categories(await paidOn('2026-02-10', token))).toEqual([
      ['Gym', 'ENTERTAINMENT'],
      ['Gym', 'ENTERTAINMENT'],
      ['Rent', 'BILLS']
    ]);
  });

  it('follows the category set on the payment itself, unless its type changed', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      recurringPayments: [monthly('Gym', '2026-01-08')]
    });
    const [gym] = (await recurringOf(token)).recurringPayments;
    await onDay('2026-01-10', () => pay(token, budgetId, [gym.id]));
    const edit = (input: Variables) => gql(EDIT_RECURRING, { id: gym.id, input }, token);

    await edit({ category: 'PERSONAL_CARE' });
    const [paid] = await paidOn('2026-01-12', token);
    expect(paid.category).toBe('PERSONAL_CARE');

    // Income now: what was paid is still an expense, so it goes back to the category it had, and
    // changing that leaves the payment's own alone
    await edit({ type: 'INCOME', category: 'INCOME' });
    expect((await paidOn('2026-01-12', token))[0].category).toBe('BILLS');
    const body = await change([paid.id as string], 'FAMILY', token);
    expect(body.data.updatePaidCategory.changedRecurringPayments).toEqual([]);
    const own = await mongoose.model('RecurringPayment').findById(gym.id).lean();
    expect(own).toMatchObject({ category: 'INCOME' });
    expect((await paidOn('2026-01-12', token))[0].category).toBe('FAMILY');
  });

  it('takes both dates of one record, and the same one twice', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-06', '2026-01-07'], amount: 10 });
    const ids = idsOf(await paidOn('2026-01-08', token), 'Tesco');
    expect(ids).toHaveLength(2);

    await change([...ids, ids[0].toUpperCase()], 'SHOPPING', token);

    expect(categories(await paidOn('2026-01-08', token))).toEqual([
      ['Tesco', 'SHOPPING'],
      ['Tesco', 'SHOPPING']
    ]);
  });

  it('refuses anything it can’t change, and then changes none of them', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    const other = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-06'], amount: 10 });
    await record(budgetId, { kind: 'SKIPPED', dates: ['2026-01-06'] });
    const skipped = await PaymentRecord.findOne({ kind: 'SKIPPED' });
    const [mine] = idsOf(await paidOn('2026-01-08', token), 'Tesco');

    expect(errorCode(await change([mine], 'SHOPPING'))).toBe('UNAUTHENTICATED');
    expect(errorCode(await change([mine], 'SHOPPING', other.token))).toBe(
      'PAYMENT_RECORD_NOT_FOUND'
    );
    for (const id of [`${new Types.ObjectId()}:0`, `${skipped!.id}:0`]) {
      expect(errorCode(await change([mine, id], 'SHOPPING', token))).toBe(
        'PAYMENT_RECORD_NOT_FOUND'
      );
    }
    expect(errorCode(await change([mine, 'nonsense'], 'SHOPPING', token))).toBe('BAD_USER_INPUT');
    expect((await change([mine], 'SNACKS', token)).errors).toBeDefined();

    expect(categories(await paidOn('2026-01-08', token))).toEqual([['Tesco', 'GROCERIES']]);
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
