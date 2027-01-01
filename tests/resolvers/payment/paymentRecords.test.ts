import mongoose from 'mongoose';
import { keepOneOffAmounts } from '../../../db/mongodb';
import { PaymentRecord } from '../../../models/payment/PaymentRecord';
import {
  owedOn,
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  errorCode,
  createUserWithBudget,
  GqlBody,
  Variables,
  debtInterestFrom,
  payingNext,
  skippingNext,
  undoingLatest
} from '../../helpers';

import { gqlWithPaydaysOn as gql } from '../../helpers/today';

// Paydays in 2030 have come by the day the API thinks it is when they're started
jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const HISTORY =
  'history { id kind dates balanceChange open debt { interest reduction balanceAfter } }';
const RECURRING = `id name nextDueDate thisCycle { kind dates } debt { balance } ${HISTORY}`;
const BUDGET = `budget { bankBalance recurringPayments { ${RECURRING} } oneOffPayments { id name paidAt } }`;

const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { ${RECURRING} } }
}`;
const UPDATE = `mutation ($id: ID!, $input: UpdateRecurringPaymentInput!) {
  updateRecurringPayment(id: $id, input: $input) { recurringPayment { ${RECURRING} } }
}`;
const ONE_OFF = `mutation ($input: CreateOneOffPaymentInput!) {
  createOneOffPayment(input: $input) { oneOffPayment { id } }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { ${BUDGET} } }`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) { markPaymentsUnpaid(input: $input) { ${BUDGET} } }`;
const SKIP = `mutation ($input: SkipRecurringPaymentsInput!) { skipRecurringPayments(input: $input) { ${BUDGET} } }`;
const OVERPAY = `mutation ($input: LogDebtOverpaymentInput!) { logDebtOverpayment(input: $input) { ${BUDGET} } }`;
const UNDO_OVERPAY = `mutation ($input: UndoDebtOverpaymentInput!) { undoDebtOverpayment(input: $input) { ${BUDGET} } }`;
const START = `mutation ($input: StartPaydayCycleInput!) { startPaydayCycle(input: $input) { ${BUDGET} } }`;
const BUDGET_QUERY = `query { ${BUDGET} }`;
const DELETE_RECURRING = `mutation ($ids: [ID!]!) { batchDeleteRecurringPayments(ids: $ids) { success } }`;
const DELETE_ONE_OFF = `mutation ($ids: [ID!]!) { batchDeleteOneOffPayments(ids: $ids) { success } }`;

const records = () => mongoose.model('PaymentRecord');

// A £100 monthly expense due 31 Jan 2030, unless the fields say otherwise
const recurring = async (token: string, budgetId: string, extra: Variables = {}) =>
  (
    await gql(
      CREATE,
      {
        input: {
          budgetId,
          name: 'Credit card',
          amount: 100,
          category: 'FINANCES',
          frequency: 'MONTHLY',
          type: 'EXPENSE',
          firstPaymentDate: '2030-01-31',
          ...extra
        }
      },
      token
    )
  ).data.createRecurringPayment.recurringPayment;

const oneOff = async (token: string, budgetId: string, name: string, dueDate = '2030-01-10') =>
  (
    await gql(
      ONE_OFF,
      { input: { budgetId, name, amount: 40, dueDate, type: 'EXPENSE', category: 'GENERAL' } },
      token
    )
  ).data.createOneOffPayment.oneOffPayment.id as string;

const pay = async (
  token: string,
  budgetId: string,
  recurringPaymentIds: string[],
  oneOffPaymentIds: string[] = []
) =>
  gql(
    PAID,
    {
      input: {
        budgetId,
        recurringPayments: await payingNext(recurringPaymentIds),
        oneOffPaymentIds
      }
    },
    token
  );
const unpay = async (
  token: string,
  budgetId: string,
  recurringPaymentIds: string[],
  oneOffPaymentIds?: string[]
) =>
  gql(
    UNPAID,
    {
      input: {
        budgetId,
        recurringPayments: await undoingLatest(recurringPaymentIds),
        oneOffPaymentIds
      }
    },
    token
  );
const startCycle = (token: string, budgetId: string, payday: string) =>
  gql(START, { input: { budgetId, payday, paidIntoBalance: 1000, leftOver: [] } }, token);

const budgetIn = (body: GqlBody) => {
  expect(body.errors).toBeUndefined();
  return (
    Object.values(body.data as Record<string, { budget?: unknown }>)[0].budget ?? body.data.budget
  );
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const onlyPayment = (body: GqlBody): any => (budgetIn(body) as any).recurringPayments[0];

const card = { balance: 1200, apr: 12 };

describe('payment history', () => {
  it('records each pay, skip, overpayment and balance change, newest first', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    // A month's £12 of interest built up by its date
    await debtInterestFrom(payment.id, { day: '2030-01-31', accrued: 12 });
    await pay(token, budgetId, [payment.id]);
    await gql(
      SKIP,
      { input: { budgetId, recurringPayments: await skippingNext([payment.id]) } },
      token
    );
    await gql(
      OVERPAY,
      {
        input: {
          budgetId,
          recurringPaymentId: payment.id,
          amount: 50,
          balance: await owedOn(payment.id)
        }
      },
      token
    );

    const { history } = onlyPayment(await gql(BUDGET_QUERY, {}, token));

    expect(history.map((record: { kind: string }) => record.kind)).toEqual([
      'OVERPAYMENT',
      'SKIPPED',
      'PAID',
      'BALANCE_SET'
    ]);
    expect(history[2]).toMatchObject({
      dates: ['2030-01-31'],
      balanceChange: -100,
      open: true,
      debt: { interest: 12, reduction: 88, balanceAfter: 1112 }
    });
    expect(history[0]).toMatchObject({
      balanceChange: -50,
      debt: { reduction: 50, balanceAfter: 1062 }
    });
    expect(history[3]).toMatchObject({
      balanceChange: 0,
      debt: { reduction: 0, balanceAfter: 1200 }
    });
  });

  it('gives one year at a time by the last date each covers, and which years it has', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { firstPaymentDate: '2030-12-31' });
    await pay(token, budgetId, [payment.id]);
    await pay(token, budgetId, [payment.id]);

    const body = await gql(
      `query ($id: ID!) { recurringPayment(id: $id) {
        historyYears
        older: history(year: 2030) { dates account }
        none: history(year: 2029) { dates }
      } }`,
      { id: payment.id },
      token
    );

    expect(body.errors).toBeUndefined();
    const { historyYears, older, none } = body.data.recurringPayment;
    expect(historyYears).toEqual([2031, 2030]);
    expect(older).toEqual([{ dates: ['2030-12-31'], account: expect.any(String) }]);
    expect(none).toEqual([]);
  });

  it('notes a balance set from a statement, and how far it moved', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });

    const body = await gql(
      UPDATE,
      { id: payment.id, input: { debt: { ...card, balance: 1150 } } },
      token
    );

    const [latest] = body.data.updateRecurringPayment.recurringPayment.history;
    expect(latest).toMatchObject({
      kind: 'BALANCE_SET',
      debt: { reduction: 50, balanceAfter: 1150 }
    });
  });

  it("doesn't note a balance when only the rate changes", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });

    const body = await gql(
      UPDATE,
      { id: payment.id, input: { debt: { ...card, apr: 20 } } },
      token
    );

    expect(body.data.updateRecurringPayment.recurringPayment.history).toHaveLength(1);
  });

  it('keeps the history when it stops being tracked as a debt', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    await pay(token, budgetId, [payment.id]);

    const body = await gql(UPDATE, { id: payment.id, input: { debt: null } }, token);

    expect(body.data.updateRecurringPayment.recurringPayment.history).toHaveLength(2);
  });

  it('leaves nothing behind when a payment is undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId);
    await pay(token, budgetId, [payment.id]);

    const undone = onlyPayment(await unpay(token, budgetId, [payment.id]));

    expect(undone).toMatchObject({ thisCycle: [], history: [] });
  });

  it("reads one payment's history on its own", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    await pay(token, budgetId, [payment.id]);

    const body = await gql(
      `query ($id: ID!) { recurringPayment(id: $id) { id name ${HISTORY} } }`,
      { id: payment.id },
      token
    );

    expect(body.errors).toBeUndefined();
    expect(body.data.recurringPayment).toMatchObject({ id: payment.id, name: 'Credit card' });
    expect(
      body.data.recurringPayment.history.map((record: { kind: string }) => record.kind)
    ).toEqual(['PAID', 'BALANCE_SET']);
  });

  it("won't read another user's payment, or one that doesn't exist", async () => {
    const owner = await createUserWithBudget();
    const payment = await recurring(owner.token, owner.budgetId);
    const other = await createUserWithBudget();
    const query = `query ($id: ID!) { recurringPayment(id: $id) { id } }`;

    expect(errorCode(await gql(query, { id: payment.id }, other.token))).toBe(
      'RECURRING_PAYMENT_NOT_FOUND'
    );
    expect(errorCode(await gql(query, { id: 'nope' }, owner.token))).toBe(
      'RECURRING_PAYMENT_NOT_FOUND'
    );
    expect(errorCode(await gql(query, { id: payment.id }))).toBe('UNAUTHENTICATED');
  });
});

describe('paid off since payday', () => {
  const PAID_OFF = `query { budget { recurringPayments { debt { paidOffThisCycle } } } }`;
  const paidOff = async (token: string) =>
    (await gql(PAID_OFF, {}, token)).data.budget.recurringPayments[0].debt.paidOffThisCycle;

  it('counts what payments took off after interest, and overpayments, until payday', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    // A month's £12 of interest built up by its date
    await debtInterestFrom(payment.id, { day: '2030-01-31', accrued: 12 });
    // Setting the balance doesn't count as paying it off
    expect(await paidOff(token)).toBe(0);

    // £100 less a month's interest at 12% on £1,200
    await pay(token, budgetId, [payment.id]);
    expect(await paidOff(token)).toBe(88);

    const overpaid = onlyPayment(
      await gql(
        OVERPAY,
        {
          input: {
            budgetId,
            recurringPaymentId: payment.id,
            amount: 50,
            balance: await owedOn(payment.id)
          }
        },
        token
      )
    );
    expect(await paidOff(token)).toBe(138);

    await gql(UNDO_OVERPAY, { input: { budgetId, recordId: overpaid.history[0].id } }, token);
    expect(await paidOff(token)).toBe(88);

    await startCycle(token, budgetId, '2030-02-27');
    expect(await paidOff(token)).toBe(0);
  });

  it('is there on a payment read on its own', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    // A month's £12 of interest built up by its date
    await debtInterestFrom(payment.id, { day: '2030-01-31', accrued: 12 });
    await pay(token, budgetId, [payment.id]);

    const body = await gql(
      `query ($id: ID!) { recurringPayment(id: $id) { debt { paidOffThisCycle } } }`,
      { id: payment.id },
      token
    );

    expect(body.data.recurringPayment.debt.paidOffThisCycle).toBe(88);
  });
});

describe('payday', () => {
  it('closes the cycle: its records stay as history but can no longer be undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId);
    await pay(token, budgetId, [payment.id]);
    await startCycle(token, budgetId, '2030-02-27');

    const afterPayday = onlyPayment(await unpay(token, budgetId, [payment.id]));

    expect(afterPayday.thisCycle).toEqual([]);
    expect(afterPayday.history).toEqual([expect.objectContaining({ kind: 'PAID', open: false })]);
    expect(afterPayday.nextDueDate).toBe('2030-02-28');
  });

  it('keeps open anything already dealt with from payday on', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId);
    await pay(token, budgetId, [payment.id]);

    const budget = budgetIn(await startCycle(token, budgetId, '2030-01-30'));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((budget as any).recurringPayments[0].thisCycle).toEqual([
      { kind: 'PAID', dates: ['2030-01-31'] }
    ]);
  });

  it('clears away paid one-offs due before it, keeping unpaid and later ones', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const paid = await oneOff(token, budgetId, 'Gift');
    const unpaid = await oneOff(token, budgetId, 'Repair');
    const later = await oneOff(token, budgetId, 'Tickets', '2030-03-05');
    await pay(token, budgetId, [], [paid, later]);

    const budget = budgetIn(await startCycle(token, budgetId, '2030-02-01'));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(
      (budget as any).oneOffPayments.map((payment: { id: string }) => payment.id).sort()
    ).toEqual([unpaid, later].sort());
    // The cleared one-off's record stays as history
    expect(await records().countDocuments({ 'payment.name': 'Gift', open: false })).toBe(1);
  });
});

describe('how much was paid', () => {
  const amounts = async () =>
    Object.fromEntries(
      (await PaymentRecord.find()).map(({ payment, amount }) => [payment.name, amount])
    );
  // A one-off logged as paid, due before the payday these tests start
  const logPaid = async (token: string, budgetId: string, name: string, extra: Variables = {}) =>
    (
      await gql(
        ONE_OFF,
        {
          input: {
            budgetId,
            name,
            amount: 42.5,
            dueDate: '2030-01-10',
            type: 'EXPENSE',
            category: 'GENERAL',
            paid: true,
            ...extra
          }
        },
        token
      )
    ).data.createOneOffPayment.oneOffPayment.id as string;

  it('is kept after payday clears a one-off away, even one that left the balance alone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await logPaid(token, budgetId, 'Tesco');
    await logPaid(token, budgetId, 'Gift', { changeBalance: false });
    await logPaid(token, budgetId, 'Refund', { type: 'INCOME', amount: 5, changeBalance: false });

    await startCycle(token, budgetId, '2030-02-01');

    expect(await mongoose.model('OneOffPayment').countDocuments()).toBe(0);
    expect(await amounts()).toEqual({ Tesco: 42.5, Gift: 42.5, Refund: 5 });
  });

  it('follows a paid one-off when it is edited', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const ids = [
      await logPaid(token, budgetId, 'Tesco'),
      await logPaid(token, budgetId, 'Gift', { changeBalance: false })
    ];
    for (const id of ids) {
      await gql(
        `mutation ($id: ID!, $input: UpdateOneOffPaymentInput!) {
          updateOneOffPayment(id: $id, input: $input) { success }
        }`,
        { id, input: { amount: 60 } },
        token
      );
    }
    expect(await amounts()).toEqual({ Tesco: 60, Gift: 60 });
  });

  it('is what went out for a recurring payment and a debt, with none for a skip', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await recurring(token, budgetId, { name: 'Gym', amount: 20 });
    const phone = await recurring(token, budgetId, { name: 'Phone' });
    // Its £100 payment takes only the £30 left
    const loan = await recurring(token, budgetId, {
      name: 'Loan',
      debt: { balance: 30, apr: 0 }
    });
    const debt = await recurring(token, budgetId, { name: 'Card', debt: card });
    await records().deleteMany({});

    await pay(token, budgetId, [gym.id, loan.id]);
    await gql(
      SKIP,
      { input: { budgetId, recurringPayments: await skippingNext([phone.id]) } },
      token
    );
    await gql(
      OVERPAY,
      { input: { budgetId, recurringPaymentId: debt.id, amount: 15, balance: 1200 } },
      token
    );

    expect(await amounts()).toEqual({ Gym: 20, Phone: null, Loan: 30, Card: 15 });
  });

  it('covers every date of a left-over payment the confirmed balance allows for', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await recurring(token, budgetId, {
      name: 'Cleaner',
      amount: 25,
      frequency: 'WEEKLY',
      firstPaymentDate: '2030-01-14'
    });
    const loan = await recurring(token, budgetId, { name: 'Loan', debt: { balance: 30, apr: 0 } });
    await records().deleteMany({});

    await gql(
      START,
      {
        input: {
          budgetId,
          payday: '2030-02-01',
          paidIntoBalance: 1000,
          leftOver: [cleaner.id, loan.id].map(recurringPaymentId => ({
            recurringPaymentId,
            outcome: 'PAID'
          }))
        }
      },
      token
    );

    // 14, 21 and 28 January
    expect(await amounts()).toEqual({ Cleaner: 75, Loan: 30 });
  });

  it('is added when the server connects to one-offs recorded without it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await logPaid(token, budgetId, 'Gift', { changeBalance: false });
    await records().updateMany({}, { $unset: { amount: '' } });
    await logPaid(token, budgetId, 'Tesco', { amount: 10 });
    await oneOff(token, budgetId, 'Repair');

    await keepOneOffAmounts();
    expect(await amounts()).toEqual({ Gift: 42.5, Tesco: 10 });

    // Later starts change nothing, and neither does a new database
    await records().updateOne({ 'payment.name': 'Gift' }, { amount: 1 });
    await keepOneOffAmounts();
    expect(await amounts()).toEqual({ Gift: 1, Tesco: 10 });
    await clearDatabase();
    await expect(keepOneOffAmounts()).resolves.toBeUndefined();
  });
});

describe('one-off payments', () => {
  it('are marked paid rather than deleted, and only come off the balance once', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gift = await oneOff(token, budgetId, 'Gift');
    await pay(token, budgetId, [], [gift]);

    const again = budgetIn(await pay(token, budgetId, [], [gift]));

    expect(again).toMatchObject({
      bankBalance: 960,
      oneOffPayments: [{ id: gift, paidAt: expect.any(String) }]
    });
  });

  it('can be made unpaid again, putting the money back', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gift = await oneOff(token, budgetId, 'Gift');
    await pay(token, budgetId, [], [gift]);

    const budget = budgetIn(await unpay(token, budgetId, [], [gift]));

    expect(budget).toMatchObject({
      bankBalance: 1000,
      oneOffPayments: [{ id: gift, paidAt: null }]
    });
    expect(await records().countDocuments()).toBe(0);
  });

  it('are removed completely when deleted, record and all, putting back what paying did', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gift = await oneOff(token, budgetId, 'Gift');
    await pay(token, budgetId, [], [gift]);

    await gql(DELETE_ONE_OFF, { ids: [gift] }, token);

    expect(await records().countDocuments()).toBe(0);
    expect(budgetIn(await gql(BUDGET_QUERY, {}, token))).toMatchObject({
      bankBalance: 1000,
      oneOffPayments: []
    });
  });
});

describe('undoDebtOverpayment', () => {
  const overpay = async (token: string, budgetId: string, id: string) => {
    const payment = onlyPayment(
      await gql(
        OVERPAY,
        { input: { budgetId, recurringPaymentId: id, amount: 200, balance: await owedOn(id) } },
        token
      )
    );
    return payment.history[0].id as string;
  };
  const undo = (token: string, budgetId: string, recordId: string) =>
    gql(UNDO_OVERPAY, { input: { budgetId, recordId } }, token);

  it('puts it back on the debt and the bank balance, leaving no record', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    const recordId = await overpay(token, budgetId, payment.id);

    const body = await undo(token, budgetId, recordId);

    expect(budgetIn(body)).toMatchObject({ bankBalance: 1000 });
    expect(onlyPayment(body)).toMatchObject({ debt: { balance: 1200 } });
    expect(onlyPayment(body).history.map((record: { kind: string }) => record.kind)).toEqual([
      'BALANCE_SET'
    ]);
  });

  it("can't take back one from before the last payday", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    const recordId = await overpay(token, budgetId, payment.id);
    await records().updateMany({}, { $set: { open: false } });

    expect(errorCode(await undo(token, budgetId, recordId))).toBe('PAYMENT_RECORD_CLOSED');
  });

  it('only takes back overpayments', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    const paid = onlyPayment(await pay(token, budgetId, [payment.id]));

    expect(errorCode(await undo(token, budgetId, paid.history[0].id))).toBe(
      'PAYMENT_RECORD_NOT_FOUND'
    );
  });

  it("can't touch someone else's", async () => {
    const owner = await createUserWithBudget();
    const payment = await recurring(owner.token, owner.budgetId, { debt: card });
    const recordId = await overpay(owner.token, owner.budgetId, payment.id);
    const other = await createUserWithBudget();

    expect(errorCode(await undo(other.token, owner.budgetId, recordId))).toBe('FORBIDDEN');
    expect(errorCode(await undo(other.token, other.budgetId, recordId))).toBe(
      'PAYMENT_RECORD_NOT_FOUND'
    );
  });
});

describe('records follow their payment', () => {
  it('are closed, not counted as paid, when the schedule changes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId);
    await pay(token, budgetId, [payment.id]);

    const body = await gql(UPDATE, { id: payment.id, input: { frequency: 'WEEKLY' } }, token);

    const updated = body.data.updateRecurringPayment.recurringPayment;
    expect(updated.thisCycle).toEqual([]);
    expect(updated.history).toEqual([expect.objectContaining({ kind: 'PAID', open: false })]);
  });

  it('stay when the payment is deleted, which keeps it out of sight rather than removing it', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await recurring(token, budgetId, { debt: card });
    await pay(token, budgetId, [payment.id]);
    const before = await records().countDocuments();

    await gql(DELETE_RECURRING, { ids: [payment.id] }, token);

    expect(await records().countDocuments()).toBe(before);
    expect(await records().countDocuments({ recurringPayment: payment.id })).toBe(before);
  });

  it('go when the budget is deleted', async () => {
    const { token, budgetId, password } = await createUserWithBudget();
    const payment = await recurring(token, budgetId);
    await pay(token, budgetId, [payment.id]);

    await gql(
      `mutation ($p: String) { deleteCurrentUser(currentPassword: $p) { success } }`,
      { p: password },
      token
    );

    expect(await records().countDocuments()).toBe(0);
  });
});
