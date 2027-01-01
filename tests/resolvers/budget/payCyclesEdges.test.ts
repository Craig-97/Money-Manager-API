import mongoose, { Types } from 'mongoose';
import {
  clearDatabase,
  createUserWithBudget,
  errorCode,
  gql,
  owedOn,
  payingNext,
  setupTestApp,
  teardownTestApp,
  undoingLatest,
  type Variables
} from '../../helpers';
import { Budget } from '../../../models/budget/Budget';
import { PaymentRecord } from '../../../models/payment/PaymentRecord';
import { toIsoDay } from '../../../utils/dates';
import { resetBankHolidays } from '../../../utils/payday/bankHolidays';
import { onDay } from '../../helpers/today';

jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const PAYDAY = { frequency: 'MONTHLY', type: 'LAST_DAY' };

interface Cycle {
  start: string;
  end: string | null;
  recordedFrom: string | null;
  payments: Variables[];
}

const cyclesOn = async (day: string, token: string): Promise<Cycle[]> => {
  const body = await onDay(day, () =>
    gql(
      `{ budget { payCycles { start end recordedFrom payments {
        kind name category type date amount estimated frequency account paysInto
      } } } }`,
      {},
      token
    )
  );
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

const ids = async (token: string) =>
  (
    await gql(
      `{ budget { payday { id } accounts { id name } recurringPayments { id name } } }`,
      {},
      token
    )
  ).data.budget;

// A one-off's record as the database has it, marked paid on the day given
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

const startPayday = (token: string, budgetId: string, payday: string, on = payday) =>
  onDay(on, () =>
    gql(
      `mutation ($input: StartPaydayCycleInput!) { startPaydayCycle(input: $input) { success } }`,
      { input: { budgetId, payday, paidIntoBalance: 1000, leftOver: [] } },
      token
    )
  );

const keptStarts = async (budgetId: string) =>
  (await Budget.findById(budgetId))?.cycleStarts.map(toIsoDay);

describe('where pay cycles start and end', () => {
  it('starts a new one on payday, before it has been started', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-29'], amount: 20 });
    await record(budgetId, { dates: ['2026-01-30'], amount: 30 });

    const cycles = await cyclesOn('2026-01-30', token);

    expect(cycles.map(({ start, payments }) => [start, payments.map(p => p.amount)])).toEqual([
      ['2026-01-30', [30]],
      ['2025-12-31', [20]]
    ]);
  });

  it('uses the last working day of the month with no payday saved', async () => {
    const { token, budgetId } = await userOn('2026-01-05', { payday: undefined });
    await mongoose.model('Payday').deleteMany({ budget: budgetId });
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });

    await startPayday(token, budgetId, '2026-01-30');

    expect((await cyclesOn('2026-02-03', token)).map(cycle => cycle.start)).toEqual([
      '2026-01-30',
      '2025-12-31'
    ]);
  });

  it('keeps every weekly payday missed', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      payday: { frequency: 'WEEKLY', type: 'SET_DAY', firstPayDate: '2026-01-02' }
    });
    await record(budgetId, { dates: ['2026-01-05'], amount: 20 });
    await startPayday(token, budgetId, '2026-01-09');
    await startPayday(token, budgetId, '2026-01-30');
    expect(await keptStarts(budgetId)).toEqual([
      '2026-01-02',
      '2026-01-09',
      '2026-01-16',
      '2026-01-23',
      '2026-01-30'
    ]);
  });

  it('adds nothing when starting a payday is refused', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    const other = await userOn('2026-01-05');
    await startPayday(token, budgetId, '2026-01-30');
    const kept = await keptStarts(budgetId);

    expect(errorCode(await startPayday(token, budgetId, '2026-02-27', '2026-02-20'))).toBe(
      'PAYDAY_IN_FUTURE'
    );
    expect((await startPayday(other.token, budgetId, '2026-02-27')).errors).toBeDefined();

    expect(await keptStarts(budgetId)).toEqual(kept);
  });

  it('doesn’t add a payday that was moved earlier once another one is moved', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });
    const { payday } = await ids(token);
    const move = (usual: string, date: string) =>
      gql(
        `mutation ($id: ID!, $for: String!, $date: String) {
          setPaydayOverride(id: $id, for: $for, date: $date) { success }
        }`,
        { id: payday.id, for: usual, date },
        token
      );
    // February's pay came three days early, and that payday was started
    expect((await move('2026-02-27', '2026-02-24')).errors).toBeUndefined();
    await startPayday(token, budgetId, '2026-02-24');
    expect((await cyclesOn('2026-03-10', token))[0].start).toBe('2026-02-24');

    // Moving March's forgets February's move, as its date has passed
    expect((await move('2026-03-31', '2026-03-30')).errors).toBeUndefined();

    expect((await cyclesOn('2026-03-10', token)).map(cycle => cycle.start)).toEqual([
      '2026-02-24',
      '2026-01-30',
      '2025-12-31'
    ]);
  });
});

describe('bank holidays', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    process.env.BANK_HOLIDAYS_URL = '';
    resetBankHolidays();
  });

  it('move paydays and payments, and losing the list keeps the paydays started', async () => {
    process.env.BANK_HOLIDAYS_URL = 'https://holidays.test/bank-holidays.json';
    global.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ 'england-and-wales': { events: [{ date: '2026-08-31' }] } })
    })) as unknown as typeof fetch;
    resetBankHolidays();
    // Mon 31 Aug is a bank holiday: pay comes on Fri 28 Aug, and a bill goes out on Tue 1 Sep
    const { token, budgetId } = await userOn('2026-08-03', {
      payday: { ...PAYDAY, bankHolidayRegion: 'ENGLAND_AND_WALES' },
      recurringPayments: [monthly('Rent', '2026-08-31', { nonWorkingDay: 'NEXT' })]
    });
    const [rent] = (await ids(token)).recurringPayments;
    await record(budgetId, { dates: ['2026-08-27'], amount: 20 });
    await record(budgetId, {
      recurringPayment: new Types.ObjectId(rent.id),
      oneOffPayment: null,
      dates: ['2026-08-31'],
      amount: 100,
      paidOn: '2026-09-04'
    });
    await startPayday(token, budgetId, '2026-08-28');
    const starts = ['2026-08-28', '2026-07-31'];

    const cycles = await cyclesOn('2026-09-05', token);
    expect(cycles.map(cycle => cycle.start)).toEqual(starts);
    expect(cycles[0].payments).toMatchObject([{ date: '2026-09-01', amount: 100 }]);

    process.env.BANK_HOLIDAYS_URL = '';
    resetBankHolidays();
    expect((await cyclesOn('2026-09-05', token)).map(cycle => cycle.start)).toEqual(starts);
  });
});

describe('what a pay cycle has in it', () => {
  it('has a first payment that was paid well before its date', async () => {
    const { token, budgetId } = await userOn('2026-01-05');
    // Paid in January for May, before anything else was
    await record(budgetId, { dates: ['2026-05-20'], amount: 300, paidOn: '2026-01-10' });
    await record(budgetId, { dates: ['2026-02-10'], amount: 20 });

    const cycles = await cyclesOn('2026-03-02', token);

    expect(cycles.flatMap(({ payments }) => payments.map(p => [p.date, p.amount]))).toEqual([
      ['2026-02-10', 20],
      ['2026-01-10', 300]
    ]);
    expect(cycles.at(-1)).toMatchObject({ start: '2025-12-31', recordedFrom: '2026-01-10' });
  });

  it('moves dates before the weekend for a payment set to go out early', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      // Sat 31 Jan goes out on Fri 30 Jan, which is payday
      recurringPayments: [monthly('Rent', '2026-01-31', { nonWorkingDay: 'BEFORE' })]
    });
    const [rent] = (await ids(token)).recurringPayments;
    await record(budgetId, { dates: ['2026-01-10'], amount: 20 });
    await record(budgetId, {
      recurringPayment: new Types.ObjectId(rent.id),
      oneOffPayment: null,
      dates: ['2026-01-31'],
      amount: 100,
      paidOn: '2026-02-03'
    });

    const [current] = await cyclesOn('2026-02-05', token);

    expect(current).toMatchObject({ start: '2026-01-30', payments: [{ date: '2026-01-30' }] });
  });

  it('has overpayments, and a debt’s last payment at what was left', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      recurringPayments: [monthly('Loan', '2026-01-08', { debt: { balance: 130, apr: 0 } })]
    });
    const [loan] = (await ids(token)).recurringPayments;
    const overpaid = await onDay('2026-01-08', async () =>
      gql(
        `mutation ($input: LogDebtOverpaymentInput!) { logDebtOverpayment(input: $input) { success } }`,
        {
          input: {
            budgetId,
            recurringPaymentId: loan.id,
            amount: 60.55,
            balance: await owedOn(loan.id)
          }
        },
        token
      )
    );
    expect(overpaid.errors).toBeUndefined();
    await onDay('2026-01-08', async () =>
      gql(
        `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { success } }`,
        {
          input: { budgetId, recurringPayments: await payingNext([loan.id]), oneOffPaymentIds: [] }
        },
        token
      )
    );

    const paid = async () =>
      (await cyclesOn('2026-01-09', token))[0].payments
        .map(p => [p.kind, p.amount])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    expect(await paid()).toEqual([
      ['OVERPAYMENT', 60.55],
      ['PAID', 69.45]
    ]);

    await gql(
      `mutation ($input: MarkPaymentsUnpaidInput!) { markPaymentsUnpaid(input: $input) { success } }`,
      {
        input: {
          budgetId,
          recurringPayments: await undoingLatest([loan.id]),
          oneOffPaymentIds: []
        }
      },
      token
    );
    expect(await paid()).toEqual([['OVERPAYMENT', 60.55]]);
  });

  it('follows a change to a one-off that’s paid, and its account once that’s deleted', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      accounts: [{ key: 'hol', name: 'Holiday', kind: 'SPENDING', balance: 300 }]
    });
    const { accounts } = await ids(token);
    const holiday = accounts.find((account: { name: string }) => account.name === 'Holiday').id;
    const added = await onDay('2026-01-12', () =>
      gql(
        `mutation ($input: CreateOneOffPaymentInput!) {
          createOneOffPayment(input: $input) { oneOffPayment { id } }
        }`,
        {
          input: {
            budgetId,
            name: 'Hotel',
            amount: 60,
            dueDate: '2026-01-10',
            type: 'EXPENSE',
            category: 'HOLIDAYS',
            account: holiday,
            paid: true
          }
        },
        token
      )
    );
    const { id } = added.data.createOneOffPayment.oneOffPayment;
    await gql(
      `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
        updateOneOffPayment(id: $id, input: $input) { success }
      }`,
      { id, input: { name: 'Big hotel', amount: 75.5, dueDate: '2026-01-11', category: 'FAMILY' } },
      token
    );
    const changed = {
      name: 'Big hotel',
      amount: 75.5,
      date: '2026-01-11',
      category: 'FAMILY',
      account: holiday
    };
    expect((await cyclesOn('2026-01-20', token))[0].payments).toMatchObject([changed]);

    await startPayday(token, budgetId, '2026-01-30');
    await gql(`mutation ($id: ID!) { deleteAccount(id: $id) { success } }`, { id: holiday }, token);

    expect((await cyclesOn('2026-02-05', token))[1].payments).toMatchObject([
      { name: 'Big hotel', amount: 75.5 }
    ]);
  });

  it('remembers that a deleted account was kept out of free to spend', async () => {
    const { token, budgetId } = await userOn('2026-01-05', {
      accounts: [
        { key: 'work', name: 'Work card', kind: 'SPENDING', balance: 300, counts: false },
        { key: 'joint', name: 'Joint', kind: 'SPENDING', balance: 300, counts: true }
      ],
      recurringPayments: [monthly('Phone', '2026-01-08', { account: 'work' })]
    });
    const { accounts, recurringPayments } = await ids(token);
    const idOf = (name: string) =>
      accounts.find((account: { name: string }) => account.name === name).id;
    const joint = new Types.ObjectId(idOf('Joint'));
    await record(budgetId, { dates: ['2026-01-10'], amount: 20, account: joint });
    // Left over at payday and said to be paid, which keeps its account too
    const started = await onDay('2026-01-30', () =>
      gql(
        `mutation ($input: StartPaydayCycleInput!) { startPaydayCycle(input: $input) { success } }`,
        {
          input: {
            budgetId,
            payday: '2026-01-30',
            paidIntoBalance: 1000,
            leftOver: [{ recurringPaymentId: recurringPayments[0].id, outcome: 'PAID' }]
          }
        },
        token
      )
    );
    expect(started.errors).toBeUndefined();
    const keptOut = async () => {
      const body = await onDay('2026-02-05', () =>
        gql(`{ budget { payCycles { payments { name account keptOut } } } }`, {}, token)
      );
      return body.data.budget.payCycles.flatMap((cycle: Cycle) => cycle.payments);
    };
    expect(await keptOut()).toEqual([
      { name: 'Tesco', account: idOf('Joint'), keptOut: false },
      { name: 'Phone', account: idOf('Work card'), keptOut: false }
    ]);

    for (const name of ['Work card', 'Joint']) {
      const gone = await gql(
        `mutation ($id: ID!) { deleteAccount(id: $id) { success } }`,
        { id: idOf(name) },
        token
      );
      expect(gone.errors).toBeUndefined();
    }

    expect(await keptOut()).toMatchObject([
      { name: 'Tesco', keptOut: false },
      { name: 'Phone', keptOut: true }
    ]);
  });
});
