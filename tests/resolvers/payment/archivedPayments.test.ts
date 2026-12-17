import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  agent,
  errorCode,
  createUserWithBudget,
  debtInterestFrom,
  type GqlBody,
  payingNext
} from '../../helpers';
import { gqlWithPaydaysOn } from '../../helpers/today';

jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { id } }
}`;
const UPDATE = `mutation ($id: ID!, $input: UpdateRecurringPaymentInput!) {
  updateRecurringPayment(id: $id, input: $input) { success }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) { markPaymentsPaid(input: $input) { success } }`;
const DELETE = `mutation ($ids: [ID!]!) {
  batchDeleteRecurringPayments(ids: $ids) { success deletedCount ids }
}`;
const START = `mutation ($input: StartPaydayCycleInput!) { startPaydayCycle(input: $input) { success } }`;
const ASSIGN = `mutation ($input: AssignPaymentAccountsInput!) {
  assignPaymentAccounts(input: $input) { success }
}`;
const ONE = `query ($id: ID!) { recurringPayment(id: $id) { id name } }`;
const BUDGET = `query { budget { bankBalance recurringPayments { id name } accounts { name balance history { kind change balanceAfter name } } } }`;
const FEED = `mutation ($input: UpdateCalendarFeedInput!) {
  updateCalendarFeed(input: $input) { budget { calendarFeed { token } } }
}`;
const NOTE = `mutation ($input: CreateNoteInput!) { createNote(input: $input) { note { id } } }`;

const UNKNOWN = '507f1f77bcf86cd799439011';
const records = () => mongoose.model('PaymentRecord');
const payments = () => mongoose.model('RecurringPayment');

const makePayment = async (
  token: string,
  budgetId: string,
  name: string,
  extra: Record<string, unknown> = {}
) => {
  const body = await gql(
    CREATE,
    {
      input: {
        budgetId,
        name,
        amount: 100,
        category: 'FINANCES',
        frequency: 'MONTHLY',
        type: 'EXPENSE',
        firstPaymentDate: '2030-01-31',
        ...extra
      }
    },
    token
  );
  expect(body.errors).toBeUndefined();
  return body.data.createRecurringPayment.recurringPayment.id as string;
};

const pay = async (token: string, budgetId: string, ids: string[]) => {
  const body = await gql(
    PAID,
    { input: { budgetId, recurringPayments: await payingNext(ids), oneOffPaymentIds: [] } },
    token
  );
  expect(body.errors).toBeUndefined();
};

const budgetOf = async (token: string) => {
  const body = await gql(BUDGET, undefined, token);
  expect(body.errors).toBeUndefined();
  return body.data.budget;
};

const remove = (token: string, ids: string[]) => gql(DELETE, { ids }, token);

describe('deleting a payment that has records', () => {
  it('keeps the payment and its records, and the history still adds up', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await makePayment(token, budgetId, 'Gym');
    await pay(token, budgetId, [gym]);
    const before = await budgetOf(token);

    const body: GqlBody = await remove(token, [gym]);

    expect(body.errors).toBeUndefined();
    expect(body.data.batchDeleteRecurringPayments).toEqual({
      success: true,
      deletedCount: 1,
      ids: [gym]
    });
    expect(await records().countDocuments()).toBe(1);
    expect(await records().countDocuments({ open: true })).toBe(0);
    expect(await payments().countDocuments()).toBe(1);
    const after = await budgetOf(token);
    // The balance and the account's history are as they were, with the payment still named in it
    expect(after.bankBalance).toBe(before.bankBalance);
    expect(after.accounts[0].history).toEqual(before.accounts[0].history);
    expect(after.accounts[0].history[0]).toMatchObject({
      kind: 'PAYMENT',
      change: -100,
      name: 'Gym'
    });
    // Each step's balance after still follows from the one before it, back to the opening balance
    const history = after.accounts[0].history as { change: number; balanceAfter: number }[];
    for (const [index, entry] of history.slice(0, -1).entries()) {
      expect(history[index + 1].balanceAfter).toBeCloseTo(entry.balanceAfter - entry.change, 2);
    }
    expect(history.at(-1)!.balanceAfter).toBeCloseTo(history.at(-1)!.change, 2);
  });

  it('keeps a debt’s records when it’s deleted after being paid off', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const card = await makePayment(token, budgetId, 'Card', {
      amount: 100,
      debt: { balance: 100, apr: 0 }
    });
    await debtInterestFrom(card, { day: '2030-01-31' });
    await pay(token, budgetId, [card]);

    expect((await remove(token, [card])).errors).toBeUndefined();

    expect(await records().countDocuments({ recurringPayment: card, kind: 'PAID' })).toBe(1);
    expect((await budgetOf(token)).recurringPayments).toEqual([]);
  });

  it('is left out of the budget, and can’t be read, changed, paid or put in a payday', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await makePayment(token, budgetId, 'Gym');
    const other = await makePayment(token, budgetId, 'Netflix');
    await pay(token, budgetId, [gym]);
    await remove(token, [gym]);

    expect((await budgetOf(token)).recurringPayments).toEqual([{ id: other, name: 'Netflix' }]);
    expect(errorCode(await gql(ONE, { id: gym }, token))).toBe('RECURRING_PAYMENT_NOT_FOUND');
    expect(errorCode(await gql(UPDATE, { id: gym, input: { amount: 1 } }, token))).toBe(
      'RECURRING_PAYMENT_NOT_FOUND'
    );
    expect(
      errorCode(
        await gql(
          PAID,
          { input: { budgetId, recurringPayments: await payingNext([gym]), oneOffPaymentIds: [] } },
          token
        )
      )
    ).toBe('RECURRING_PAYMENT_NOT_FOUND');
    expect(
      errorCode(
        await gql(
          ASSIGN,
          { input: { budgetId, payments: [{ recurringPaymentId: gym, accountId: null }] } },
          token
        )
      )
    ).toBe('RECURRING_PAYMENT_NOT_FOUND');
    expect(
      errorCode(
        await gqlWithPaydaysOn(
          START,
          {
            input: {
              budgetId,
              payday: '2030-01-01',
              paidIntoBalance: 1000,
              leftOver: [{ recurringPaymentId: gym, outcome: 'PAID' }]
            }
          },
          token
        )
      )
    ).toBe('RECURRING_PAYMENT_NOT_FOUND');
    // Deleting it again finds nothing, like deleting any payment twice
    expect(errorCode(await remove(token, [gym]))).toBe('RECURRING_PAYMENTS_NOT_FOUND');
  });

  it('is left out of a payday’s left-over payments', async () => {
    const { token, budgetId } = await createUserWithBudget();
    // Due two years ago, so a payday today would otherwise be missing it
    const old = await makePayment(token, budgetId, 'Old', { firstPaymentDate: '2020-01-01' });
    await pay(token, budgetId, [old]);
    await remove(token, [old]);

    const body = await gqlWithPaydaysOn(
      START,
      { input: { budgetId, payday: '2030-01-01', paidIntoBalance: 1000, leftOver: [] } },
      token
    );

    expect(body.errors).toBeUndefined();
    // Nothing of the archived payment moved: still one record, the one from paying it
    expect(await records().countDocuments({ recurringPayment: old })).toBe(1);
  });

  it('is left out of the calendar feed', async () => {
    const { token, budgetId } = await createUserWithBudget();
    // Due within the next year, which is all the feed covers
    const soon = { firstPaymentDate: new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10) };
    const gym = await makePayment(token, budgetId, 'Gym', soon);
    await makePayment(token, budgetId, 'Netflix', soon);
    await pay(token, budgetId, [gym]);
    const feed = await gql(FEED, { input: { budgetId, enabled: true } }, token);
    const feedToken = feed.data.updateCalendarFeed.budget.calendarFeed.token as string;
    expect((await agent().get(`/cal/${feedToken}.ics`)).text).toContain('SUMMARY:Gym due');

    await remove(token, [gym]);

    const text = (await agent().get(`/cal/${feedToken}.ics`)).text;
    expect(text).toContain('SUMMARY:Netflix due');
    expect(text).not.toContain('Gym');
  });

  it('lets its name be used again, and can’t be linked from a note', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await makePayment(token, budgetId, 'Gym');
    await pay(token, budgetId, [gym]);
    await remove(token, [gym]);

    expect(await makePayment(token, budgetId, 'Gym')).not.toBe(gym);
    const note = await gql(
      NOTE,
      { input: { budgetId, body: 'About it', date: '2030-11-07', payment: gym } },
      token
    );
    expect(errorCode(note)).toBe('BAD_USER_INPUT');
    expect(note.errors?.[0].message).toContain('does not exist on this budget');
  });

  it('keeps the records of every payment deleted together, and deletes those without', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const paid = await makePayment(token, budgetId, 'Paid');
    const untouched = await makePayment(token, budgetId, 'Untouched');
    await pay(token, budgetId, [paid]);

    const body = await remove(token, [paid, untouched]);

    expect(body.data.batchDeleteRecurringPayments).toEqual({
      success: true,
      deletedCount: 2,
      ids: [paid, untouched]
    });
    expect(await records().countDocuments()).toBe(1);
    expect(await payments().countDocuments()).toBe(1);
    expect(await payments().countDocuments({ _id: untouched })).toBe(0);
  });
});

describe('deleting a payment with no records', () => {
  it('removes it completely', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await makePayment(token, budgetId, 'Gym');

    const body = await remove(token, [gym]);

    expect(body.data.batchDeleteRecurringPayments.deletedCount).toBe(1);
    expect(await payments().countDocuments()).toBe(0);
  });

  it('still fails when any payment is missing, deleting none', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await makePayment(token, budgetId, 'Gym');
    await pay(token, budgetId, [gym]);

    expect(errorCode(await remove(token, [gym, UNKNOWN]))).toBe('RECURRING_PAYMENTS_NOT_FOUND');
    expect(await payments().countDocuments({ archivedAt: null })).toBe(1);
  });
});

describe('payments from before archiving', () => {
  it('have no archivedAt and are still in use', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await makePayment(token, budgetId, 'Gym');
    await payments().collection.updateOne(
      { _id: new mongoose.Types.ObjectId(gym) },
      { $unset: { archivedAt: '' } }
    );

    expect((await budgetOf(token)).recurringPayments).toEqual([{ id: gym, name: 'Gym' }]);
    expect((await gql(UPDATE, { id: gym, input: { amount: 5 } }, token)).errors).toBeUndefined();
  });
});
