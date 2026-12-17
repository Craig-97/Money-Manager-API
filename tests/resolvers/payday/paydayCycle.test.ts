import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  errorCode,
  createUserWithBudget,
  debtInterestFrom,
  payingNext
} from '../../helpers';
import mongoose from 'mongoose';
import { nextOccurrence, ukDay } from '../../../utils/dates';
import { resetBankHolidays } from '../../../utils/payday/bankHolidays';

import { gqlWithPaydaysOn as gql } from '../../helpers/today';

// Paydays in 2030 have come by the day the API thinks it is when they're started
jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const FIELDS = 'id name nextDueDate thisCycle { kind dates }';
const CREATE = `mutation ($input: CreateRecurringPaymentInput!) {
  createRecurringPayment(input: $input) { recurringPayment { ${FIELDS} } }
}`;
const UPDATE = `mutation ($id: ID!, $input: UpdateRecurringPaymentInput!) {
  updateRecurringPayment(id: $id, input: $input) { recurringPayment { ${FIELDS} } }
}`;
const START = `mutation ($input: StartPaydayCycleInput!) {
  startPaydayCycle(input: $input) {
    success
    budget { bankBalance cycleStartedOn recurringPayments { ${FIELDS} } }
  }
}`;
const PAID = `mutation ($input: MarkPaymentsPaidInput!) {
  markPaymentsPaid(input: $input) {
    budget { bankBalance recurringPayments { ${FIELDS} } oneOffPayments { id paidAt } }
  }
}`;
const UNPAID = `mutation ($input: MarkPaymentsUnpaidInput!) {
  markPaymentsUnpaid(input: $input) {
    budget { bankBalance recurringPayments { ${FIELDS} } }
  }
}`;
const SKIP = `mutation ($input: SkipRecurringPaymentsInput!) {
  skipRecurringPayments(input: $input) {
    success
    budget { bankBalance recurringPayments { ${FIELDS} } }
  }
}`;

// Dates come back through GraphQL String as epoch milliseconds
// Days come back as YYYY-MM-DD
const apiDate = (iso: string) => iso;

/*
 * Sets the date to shortly before these tests' payments start in 2030, so a payday then is the
 * next one: skipping goes no further ahead than that. Only the date: timers carry on as usual.
 */
const setTodayBefore2030 = () => {
  jest.useFakeTimers({
    now: new Date('2029-12-15T12:00:00Z'),
    advanceTimers: true,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout'
    ]
  });
};

const paid = (...dates: string[]) => ({
  kind: 'PAID',
  dates: dates.map(apiDate)
});
const skipped = (...dates: string[]) => ({
  kind: 'SKIPPED',
  dates: dates.map(apiDate)
});

// A £20 monthly expense unless the fields say otherwise
const createPayment = async (
  token: string,
  budgetId: string,
  name: string,
  firstPaymentDate: string,
  fields: Record<string, unknown> = {}
) => {
  const body = await gql(
    CREATE,
    {
      input: {
        budgetId,
        name,
        amount: 20,
        category: 'SUBSCRIPTIONS',
        frequency: 'MONTHLY',
        type: 'EXPENSE',
        firstPaymentDate,
        ...fields
      }
    },
    token
  );
  return body.data.createRecurringPayment.recurringPayment;
};

// Pays recurring payments' next dates, as the dashboard does
const markPaid = async (token: string, budgetId: string, ids: string[]) =>
  gql(
    PAID,
    { input: { budgetId, recurringPayments: await payingNext(ids), oneOffPaymentIds: [] } },
    token
  );

const markUnpaid = (token: string, budgetId: string, ids: string[]) =>
  gql(UNPAID, { input: { budgetId, recurringPaymentIds: ids } }, token);

const skip = (token: string, budgetId: string, ids: string[], until?: string) =>
  gql(SKIP, { input: { budgetId, recurringPaymentIds: ids, until } }, token);

// Starts a cycle, saying the left-over payments listed didn't go out, so they move on as skipped
const startCycle = (token: string, budgetId: string, payday: string, skippedIds: string[]) =>
  gql(
    START,
    {
      input: {
        budgetId,
        payday,
        paidIntoBalance: 0,
        leftOver: skippedIds.map(recurringPaymentId => ({ recurringPaymentId, outcome: 'SKIPPED' }))
      }
    },
    token
  );

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const byName = (payments: any[]): Record<string, any> =>
  Object.fromEntries(payments.map(payment => [payment.name, payment]));

describe('recurring payment due dates', () => {
  it('is due on its first payment date when that is still to come, with nothing paid or skipped', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await createPayment(token, budgetId, 'Netflix', '2030-01-31');

    expect(payment).toMatchObject({
      nextDueDate: apiDate('2030-01-31'),
      thisCycle: []
    });
  });

  it('is due on its next date from today when the first payment has passed', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const payment = await createPayment(token, budgetId, 'Gym', '2020-01-15');

    const expected = nextOccurrence(
      { firstPaymentDate: new Date('2020-01-15'), frequency: 'MONTHLY' },
      ukDay()
    );
    expect(payment.nextDueDate).toBe(expected?.toISOString().slice(0, 10));
  });

  it('is due from the budget setup too', async () => {
    const { token, budgetId } = await createUserWithBudget({
      budget: {
        recurringPayments: [
          {
            name: 'Rent',
            amount: 500,
            category: 'BILLS',
            frequency: 'MONTHLY',
            type: 'EXPENSE',
            firstPaymentDate: '2030-02-01'
          }
        ]
      }
    });
    const budget = await gql(
      `query ($id: ID) { budget(id: $id) { recurringPayments { ${FIELDS} } } }`,
      { id: budgetId },
      token
    );
    expect(budget.data.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-02-01'),
      thisCycle: []
    });
  });

  it('moves on to its next date once paid or skipped, recording the date it dealt with', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-10');

    await markPaid(token, budgetId, [netflix.id]);
    const body = await skip(token, budgetId, [gym.id]);

    const payments = byName(body.data.skipRecurringPayments.budget.recurringPayments);
    // 31 Jan moves on to the end of February
    expect(payments.Netflix).toMatchObject({
      nextDueDate: apiDate('2030-02-28'),
      thisCycle: [paid('2030-01-31')]
    });
    expect(payments.Gym).toMatchObject({
      nextDueDate: apiDate('2030-02-10'),
      thisCycle: [skipped('2030-01-10')]
    });
  });

  it('starts again on its new date when the schedule changes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    await markPaid(token, budgetId, [id]);

    const body = await gql(UPDATE, { id, input: { firstPaymentDate: '2030-03-05' } }, token);

    expect(body.data.updateRecurringPayment.recurringPayment).toMatchObject({
      nextDueDate: apiDate('2030-03-05'),
      thisCycle: []
    });
  });

  it("keeps what's been paid when only its last payment changes", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await createPayment(token, budgetId, 'Phone', '2030-01-10');
    await markPaid(token, budgetId, [id]);

    const body = await gql(UPDATE, { id, input: { lastPaymentDate: '2030-06-10' } }, token);

    expect(body.data.updateRecurringPayment.recurringPayment).toMatchObject({
      nextDueDate: apiDate('2030-02-10'),
      thisCycle: [paid('2030-01-10')]
    });
  });

  it('has no date left when its new last payment is before the date due', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await createPayment(token, budgetId, 'Phone', '2030-01-10');
    await markPaid(token, budgetId, [id]);

    const body = await gql(UPDATE, { id, input: { lastPaymentDate: '2030-01-10' } }, token);

    expect(body.data.updateRecurringPayment.recurringPayment).toMatchObject({
      nextDueDate: null,
      thisCycle: [paid('2030-01-10')]
    });
  });

  it("carries on after the latest date paid when an ended payment's last payment is removed", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await createPayment(token, budgetId, 'Phone', '2030-01-10', {
      lastPaymentDate: '2030-01-10'
    });
    await markPaid(token, budgetId, [id]);

    const body = await gql(UPDATE, { id, input: { lastPaymentDate: null } }, token);

    expect(body.data.updateRecurringPayment.recurringPayment).toMatchObject({
      nextDueDate: apiDate('2030-02-10'),
      thisCycle: [paid('2030-01-10')]
    });
  });

  it('keeps its dates when its renewal changes', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const { id } = await createPayment(token, budgetId, 'Phone', '2030-01-10');
    await markPaid(token, budgetId, [id]);

    const body = await gql(
      UPDATE,
      { id, input: { renewalDate: '2031-01-10', renewalReminder: { off: false, days: 30 } } },
      token
    );

    expect(body.data.updateRecurringPayment.recurringPayment).toMatchObject({
      nextDueDate: apiDate('2030-02-10'),
      thisCycle: [paid('2030-01-10')]
    });
  });
});

describe('a new budget', () => {
  it('counts setup as the start of its first cycle', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const body = await gql(
      `query ($id: ID) { budget(id: $id) { cycleStartedOn } }`,
      { id: budgetId },
      token
    );
    expect(body.data.budget.cycleStartedOn).toBe(ukDay().toISOString().slice(0, 10));
  });
});

// Sets when the budget's current cycle started, which a new budget has as today
const cycleStartedOn = (budgetId: string, day: string) =>
  mongoose.model('Budget').updateOne({ _id: budgetId }, { cycleStartedOn: new Date(day) });

describe('which payday can be started', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const day = (offset: number) =>
    new Date(ukDay().getTime() + offset * DAY).toISOString().slice(0, 10);
  const startOn = (token: string, budgetId: string, payday: string, paidIntoBalance = 2500) =>
    gql(START, { input: { budgetId, payday, paidIntoBalance, leftOver: [] } }, token);
  const balanceOf = async (token: string) =>
    (await gql('query { budget { bankBalance cycleStartedOn } }', {}, token)).data.budget;

  it('starts a normal payday, today or a few days ago', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await cycleStartedOn(budgetId, day(-31));

    const late = await startOn(token, budgetId, day(-3), 1800);
    expect(late.errors).toBeUndefined();
    expect(late.data.startPaydayCycle.budget).toMatchObject({
      bankBalance: 1800,
      cycleStartedOn: apiDate(day(-3))
    });

    const today = await startOn(token, budgetId, day(0), 2500);
    expect(today.errors).toBeUndefined();
    expect(today.data.startPaydayCycle.budget.bankBalance).toBe(2500);
  });

  it.each([
    ['2019-01-31', 'PAYDAY_ALREADY_STARTED'],
    ['9999-12-31', 'PAYDAY_IN_FUTURE']
  ])('refuses %s without changing the balance', async (payday, code) => {
    const { token, budgetId } = await createUserWithBudget();
    await cycleStartedOn(budgetId, day(-31));
    const before = await balanceOf(token);

    const body = await startOn(token, budgetId, payday);

    expect(errorCode(body)).toBe(code);
    expect(await balanceOf(token)).toEqual(before);
  });

  it('refuses tomorrow', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await cycleStartedOn(budgetId, day(-31));

    expect(errorCode(await startOn(token, budgetId, day(1)))).toBe('PAYDAY_IN_FUTURE');
  });

  it('refuses a second start for the same payday, as from a tab left open', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await cycleStartedOn(budgetId, day(-31));
    expect((await startOn(token, budgetId, day(-2), 1800)).errors).toBeUndefined();
    const stale = await startOn(token, budgetId, day(-2), 999);

    expect(errorCode(stale)).toBe('PAYDAY_ALREADY_STARTED');
    expect((await balanceOf(token)).bankBalance).toBe(1800);
  });

  it('refuses a payday before the current cycle started', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await cycleStartedOn(budgetId, day(-10));

    expect(errorCode(await startOn(token, budgetId, day(-20)))).toBe('PAYDAY_ALREADY_STARTED');
  });
});

describe('startPaydayCycle', () => {
  it('sets the balance and moves on left-over payments that are paid or skipped', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    await createPayment(token, budgetId, 'Gym', '2030-01-10');

    const body = await gql(
      START,
      {
        input: {
          budgetId,
          payday: '2030-02-01',
          paidIntoBalance: 2500.5,
          leftOver: [{ recurringPaymentId: netflix.id, outcome: 'SKIPPED' }]
        }
      },
      token
    );

    expect(body.errors).toBeUndefined();
    const { budget } = body.data.startPaydayCycle;
    expect(budget.bankBalance).toBe(2500.5);
    expect(budget.cycleStartedOn).toBe(apiDate('2030-02-01'));
    const payments = byName(budget.recurringPayments);
    expect(payments.Netflix.nextDueDate).toBe(apiDate('2030-02-28'));
    // Not listed, so still due on its date in the last cycle
    expect(payments.Gym.nextDueDate).toBe(apiDate('2030-01-10'));
  });

  it('clears what was paid or skipped in the cycle that ended', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-10');
    await markPaid(token, budgetId, [netflix.id]);
    await skip(token, budgetId, [gym.id]);

    const body = await startCycle(token, budgetId, '2030-02-01', []);

    const payments = byName(body.data.startPaydayCycle.budget.recurringPayments);
    expect(payments.Netflix).toMatchObject({
      nextDueDate: apiDate('2030-02-28'),
      thisCycle: []
    });
    expect(payments.Gym).toMatchObject({
      nextDueDate: apiDate('2030-02-10'),
      thisCycle: []
    });
  });

  it('keeps dates dealt with from payday on, so they can still be undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-28', {
      frequency: 'WEEKLY'
    });
    await markPaid(token, budgetId, [cleaner.id]);
    await markPaid(token, budgetId, [cleaner.id]);

    const body = await startCycle(token, budgetId, '2030-02-01', [cleaner.id]);

    expect(body.data.startPaydayCycle.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-02-11'),
      thisCycle: [paid('2030-02-04')]
    });
  });

  it('moves a payment on to its first date from payday, not from today', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-21', {
      frequency: 'WEEKLY'
    });

    const body = await startCycle(token, budgetId, '2030-02-01', [cleaner.id]);

    expect(body.data.startPaydayCycle.budget.recurringPayments[0].nextDueDate).toBe(
      apiDate('2030-02-04')
    );
  });

  it('leaves payments due from payday on where they are, as they belong to the new cycle', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await createPayment(token, budgetId, 'Gym', '2030-02-04');

    const body = await startCycle(token, budgetId, '2030-01-31', [gym.id]);

    expect(body.errors).toBeUndefined();
    expect(body.data.startPaydayCycle.budget.recurringPayments[0].nextDueDate).toBe(
      apiDate('2030-02-04')
    );
  });

  it("refuses another user's budget", async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();

    const body = await startCycle(other.token, owner.budgetId, '2030-01-31', []);

    expect(errorCode(body)).toBe('FORBIDDEN');
  });

  it("refuses payments that aren't on the budget", async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();
    const theirs = await createPayment(other.token, other.budgetId, 'Theirs', '2030-01-31');

    const body = await startCycle(owner.token, owner.budgetId, '2030-01-31', [theirs.id]);

    expect(errorCode(body)).toBe('RECURRING_PAYMENT_NOT_FOUND');
  });

  describe('what happened to the payments', () => {
    const HISTORY = `mutation ($input: StartPaydayCycleInput!) {
      startPaydayCycle(input: $input) {
        budget {
          bankBalance
          recurringPayments { name nextDueDate debt { balance } thisCycle { kind dates } history { kind balanceChange open dates } }
          oneOffPayments { name paidAt }
        }
      }
    }`;
    const DAY = 24 * 60 * 60 * 1000;
    // A day relative to today, as YYYY-MM-DD, for payments that have to be due before today
    const day = (offset: number) =>
      new Date(ukDay().getTime() + offset * DAY).toISOString().slice(0, 10);
    const start = (token: string, input: Record<string, unknown>) =>
      gql(HISTORY, { input: { paidIntoBalance: 500, alreadyPaid: null, ...input } }, token);

    it('records a left-over payment as paid without changing the confirmed balance, but pays down a debt', async () => {
      const { token, budgetId } = await createUserWithBudget();
      const card = await createPayment(token, budgetId, 'Card', '2030-01-10', {
        category: 'FINANCES',
        debt: { balance: 1000, apr: 12, startingBalance: 1000 }
      });
      // £10 of interest built up by its date
      await debtInterestFrom(card.id, { day: '2030-01-10', accrued: 10 });

      const body = await start(token, {
        budgetId,
        payday: '2030-02-01',
        leftOver: [{ recurringPaymentId: card.id, outcome: 'PAID' }]
      });

      expect(body.errors).toBeUndefined();
      const { budget } = body.data.startPaydayCycle;
      expect(budget.bankBalance).toBe(500);
      // £10 of interest goes on first, then the £20 comes off
      expect(budget.recurringPayments[0]).toMatchObject({
        nextDueDate: apiDate('2030-02-10'),
        debt: { balance: 990 },
        thisCycle: []
      });
      // Alongside the record of the balance being set when the debt was added
      expect(budget.recurringPayments[0].history).toContainEqual({
        kind: 'PAID',
        balanceChange: 0,
        open: false,
        dates: [apiDate('2030-01-10')]
      });
    });

    it("records a left-over payment that didn't go out as skipped, and leaves one still to pay overdue", async () => {
      const { token, budgetId } = await createUserWithBudget();
      const gym = await createPayment(token, budgetId, 'Gym', '2030-01-10');
      const phone = await createPayment(token, budgetId, 'Phone', '2030-01-12');

      const body = await start(token, {
        budgetId,
        payday: '2030-02-01',
        leftOver: [
          { recurringPaymentId: gym.id, outcome: 'SKIPPED' },
          { recurringPaymentId: phone.id, outcome: 'DUE' }
        ]
      });

      const payments = byName(body.data.startPaydayCycle.budget.recurringPayments);
      expect(payments.Gym).toMatchObject({
        nextDueDate: apiDate('2030-02-10'),
        history: [
          { kind: 'SKIPPED', balanceChange: 0, open: false, dates: [apiDate('2030-01-10')] }
        ]
      });
      expect(payments.Phone).toMatchObject({ nextDueDate: apiDate('2030-01-12'), history: [] });
    });

    it('records every left-over date of a weekly payment', async () => {
      const { token, budgetId } = await createUserWithBudget();
      const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-14', {
        frequency: 'WEEKLY'
      });

      const body = await start(token, {
        budgetId,
        payday: '2030-02-01',
        leftOver: [{ recurringPaymentId: cleaner.id, outcome: 'PAID' }]
      });

      expect(body.data.startPaydayCycle.budget.recurringPayments[0]).toMatchObject({
        nextDueDate: apiDate('2030-02-04'),
        history: [{ kind: 'PAID', dates: ['2030-01-14', '2030-01-21', '2030-01-28'].map(apiDate) }]
      });
    });

    it('records payments that already went out since payday as paid in the new cycle, so they can be undone', async () => {
      const { token, budgetId } = await createUserWithBudget();
      await cycleStartedOn(budgetId, '2020-01-01');
      // Due yesterday and not yet marked paid
      // Days from today, so on the day it's due whatever day that is
      const gym = await createPayment(token, budgetId, 'Gym', day(-8), {
        frequency: 'WEEKLY',
        nonWorkingDay: 'ON_DAY'
      });
      await mongoose
        .model('RecurringPayment')
        .updateOne({ _id: gym.id }, { nextDueDate: new Date(day(-1)) });

      const body = await start(token, {
        budgetId,
        payday: day(-2),
        leftOver: [],
        alreadyPaid: { recurringPaymentIds: [gym.id], oneOffPaymentIds: [] }
      });

      expect(body.errors).toBeUndefined();
      const { budget } = body.data.startPaydayCycle;
      expect(budget.bankBalance).toBe(500);
      expect(budget.recurringPayments[0].thisCycle).toEqual([paid(day(-1))]);
      expect(budget.recurringPayments[0].history).toEqual([
        { kind: 'PAID', balanceChange: 0, open: true, dates: [apiDate(day(-1))] }
      ]);

      // Undone, the balance stays put, as nothing came off it
      const undone = await markUnpaid(token, budgetId, [gym.id]);
      expect(undone.data.markPaymentsUnpaid.budget).toMatchObject({ bankBalance: 500 });
      expect(undone.data.markPaymentsUnpaid.budget.recurringPayments[0].nextDueDate).toBe(
        apiDate(day(-1))
      );
    });

    it('marks one-off payments that already went out as paid without changing the balance', async () => {
      const { token, budgetId } = await createUserWithBudget();
      await cycleStartedOn(budgetId, '2020-01-01');
      const created = await gql(
        `mutation ($input: CreateOneOffPaymentInput!) { createOneOffPayment(input: $input) { oneOffPayment { id } } }`,
        {
          input: {
            budgetId,
            name: 'Gift',
            amount: 30,
            dueDate: day(-1),
            type: 'EXPENSE',
            category: 'GENERAL'
          }
        },
        token
      );
      const gift = created.data.createOneOffPayment.oneOffPayment.id;

      const body = await start(token, {
        budgetId,
        payday: day(-2),
        leftOver: [],
        alreadyPaid: { recurringPaymentIds: [], oneOffPaymentIds: [gift] }
      });

      const { budget } = body.data.startPaydayCycle;
      expect(budget.bankBalance).toBe(500);
      expect(budget.oneOffPayments).toEqual([{ name: 'Gift', paidAt: expect.any(String) }]);
    });

    it('refuses an unknown left-over outcome', async () => {
      const { token, budgetId } = await createUserWithBudget();
      const gym = await createPayment(token, budgetId, 'Gym', '2030-01-10');

      const body = await start(token, {
        budgetId,
        payday: '2030-02-01',
        leftOver: [{ recurringPaymentId: gym.id, outcome: 'MAYBE' }]
      });

      expect(body.errors).toBeDefined();
    });
  });
});

describe('marking payments paid', () => {
  const ONE_OFF = `mutation ($input: CreateOneOffPaymentInput!) {
    createOneOffPayment(input: $input) { oneOffPayment { id } }
  }`;

  const oneOff = async (
    token: string,
    budgetId: string,
    name: string,
    amount: number,
    type: string
  ) =>
    (
      await gql(
        ONE_OFF,
        {
          input: {
            budgetId,
            name,
            amount,
            dueDate: '2030-01-01',
            type,
            category: 'GENERAL'
          }
        },
        token
      )
    ).data.createOneOffPayment.oneOffPayment.id;

  it('takes a recurring payment off the balance and moves it on to its next date', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');

    const body = await markPaid(token, budgetId, [netflix.id]);

    expect(body.errors).toBeUndefined();
    const { budget } = body.data.markPaymentsPaid;
    // The test budget starts with £1,000 and Netflix is £20
    expect(budget.bankBalance).toBe(980);
    expect(budget.recurringPayments).toEqual([
      expect.objectContaining({
        nextDueDate: apiDate('2030-02-28'),
        thisCycle: [paid('2030-01-31')]
      })
    ]);
  });

  it('pays one date at a time, for a payment due more than once a cycle', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-07', {
      frequency: 'WEEKLY'
    });

    await markPaid(token, budgetId, [cleaner.id]);
    const body = await markPaid(token, budgetId, [cleaner.id]);

    const { budget } = body.data.markPaymentsPaid;
    expect(budget.bankBalance).toBe(960);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-01-21'),
      thisCycle: [paid('2030-01-07'), paid('2030-01-14')]
    });
  });

  it('has nothing to pay once a payment has ended', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const ended = await createPayment(token, budgetId, 'Old gym', '2020-01-15', {
      lastPaymentDate: '2020-03-15'
    });

    const body = await markPaid(token, budgetId, [ended.id]);

    const { budget } = body.data.markPaymentsPaid;
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: null,
      thisCycle: []
    });
  });

  it('settles one-off payments, adding income, and keeps them marked paid until payday', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gift = await oneOff(token, budgetId, 'Gift', 75.5, 'EXPENSE');
    const refund = await oneOff(token, budgetId, 'Refund', 10, 'INCOME');
    const kept = await oneOff(token, budgetId, 'Later', 5, 'EXPENSE');

    const body = await gql(
      PAID,
      {
        input: {
          budgetId,
          recurringPayments: [],
          oneOffPaymentIds: [gift, refund]
        }
      },
      token
    );

    const { budget } = body.data.markPaymentsPaid;
    expect(budget.bankBalance).toBe(934.5);
    expect(budget.oneOffPayments).toEqual([
      { id: kept, paidAt: null },
      { id: refund, paidAt: expect.any(String) },
      { id: gift, paidAt: expect.any(String) }
    ]);
  });

  it('returns whatever is selected on the budget, notes included', async () => {
    const { token, budgetId } = await createUserWithBudget();
    await gql(
      `mutation ($input: CreateNoteInput!) { createNote(input: $input) { success } }`,
      { input: { budgetId, body: 'Pay rent' } },
      token
    );

    const body = await gql(
      `mutation ($input: MarkPaymentsPaidInput!) {
        markPaymentsPaid(input: $input) { budget { id notes { body } } }
      }`,
      { input: { budgetId, recurringPayments: [], oneOffPaymentIds: [] } },
      token
    );

    expect(body.errors).toBeUndefined();
    expect(body.data.markPaymentsPaid.budget).toEqual({
      id: budgetId,
      notes: [{ body: 'Pay rent' }]
    });
  });

  it("refuses another user's budget", async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();

    const body = await gql(
      PAID,
      {
        input: {
          budgetId: owner.budgetId,
          recurringPayments: [],
          oneOffPaymentIds: []
        }
      },
      other.token
    );

    expect(errorCode(body)).toBe('FORBIDDEN');
  });
});

describe('markPaymentsUnpaid', () => {
  it('puts the amount back and brings the paid date back', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    await markPaid(token, budgetId, [netflix.id]);

    const body = await markUnpaid(token, budgetId, [netflix.id]);

    const { budget } = body.data.markPaymentsUnpaid;
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-01-31'),
      thisCycle: []
    });
  });

  it('undoes only the latest date paid', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-07', {
      frequency: 'WEEKLY'
    });
    await markPaid(token, budgetId, [cleaner.id]);
    await markPaid(token, budgetId, [cleaner.id]);

    const body = await markUnpaid(token, budgetId, [cleaner.id]);

    const { budget } = body.data.markPaymentsUnpaid;
    expect(budget.bankBalance).toBe(980);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-01-14'),
      thisCycle: [paid('2030-01-07')]
    });
  });

  it('brings a skipped date back without touching the balance', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    await skip(token, budgetId, [netflix.id]);

    const body = await markUnpaid(token, budgetId, [netflix.id]);

    expect(body.errors).toBeUndefined();
    const { budget } = body.data.markPaymentsUnpaid;
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-01-31'),
      thisCycle: []
    });
  });

  it('leaves a payment with nothing to undo alone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');

    const body = await markUnpaid(token, budgetId, [netflix.id]);

    const { budget } = body.data.markPaymentsUnpaid;
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0].nextDueDate).toBe(apiDate('2030-01-31'));
  });
});

describe('skipRecurringPayments', () => {
  beforeEach(setTodayBefore2030);
  afterEach(() => jest.useRealTimers());

  it('skips the next date without touching the balance', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');

    const body = await skip(token, budgetId, [netflix.id]);

    expect(body.errors).toBeUndefined();
    const { success, budget } = body.data.skipRecurringPayments;
    expect(success).toBe(true);
    expect(budget.bankBalance).toBe(1000);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-02-28'),
      thisCycle: [skipped('2030-01-31')]
    });
  });

  it('skips the date after one already paid', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');
    await markPaid(token, budgetId, [netflix.id]);

    const body = await skip(token, budgetId, [netflix.id]);

    const { budget } = body.data.skipRecurringPayments;
    // Only the paid date's £20 has come off
    expect(budget.bankBalance).toBe(980);
    expect(budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-03-31'),
      thisCycle: [paid('2030-01-31'), skipped('2030-02-28')]
    });
  });

  it('skips every date before until at once, and brings them back together', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-07', {
      frequency: 'WEEKLY'
    });

    const body = await skip(token, budgetId, [cleaner.id], '2030-01-31');

    expect(body.data.skipRecurringPayments.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-02-04'),
      thisCycle: [skipped('2030-01-07', '2030-01-14', '2030-01-21', '2030-01-28')]
    });

    const undone = await markUnpaid(token, budgetId, [cleaner.id]);
    expect(undone.data.markPaymentsUnpaid.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-01-07'),
      thisCycle: []
    });
  });

  it('skips nothing when the next date is from until on', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');

    const body = await skip(token, budgetId, [netflix.id], '2030-01-31');

    expect(body.data.skipRecurringPayments.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2030-01-31'),
      thisCycle: []
    });
  });

  it("rejects an until that isn't a date", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const netflix = await createPayment(token, budgetId, 'Netflix', '2030-01-31');

    const body = await skip(token, budgetId, [netflix.id], 'next payday');

    expect(errorCode(body)).toBe('BAD_USER_INPUT');
  });

  it('skips up to a payday two years ahead, as yearly pay moved later can be', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-31', {
      frequency: 'ANNUALLY'
    });

    const body = await skip(token, budgetId, [gym.id], '2031-12-15');

    expect(body.errors).toBeUndefined();
    expect(body.data.skipRecurringPayments.budget.recurringPayments[0]).toMatchObject({
      nextDueDate: apiDate('2032-01-31'),
      thisCycle: [skipped('2030-01-31', '2031-01-31')]
    });
  });

  it('rejects an until further ahead than any payday, leaving the payment alone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    const cleaner = await createPayment(token, budgetId, 'Cleaner', '2030-01-07', {
      frequency: 'WEEKLY'
    });

    for (const until of ['2032-02-01', '9999-12-31']) {
      const body = await skip(token, budgetId, [cleaner.id], until);
      expect(errorCode(body)).toBe('BAD_USER_INPUT');
      expect(body.errors?.[0].extensions?.field).toBe('until');
    }
    const mine = await gql(
      `query { budget { recurringPayments { nextDueDate thisCycle { kind } } } }`,
      undefined,
      token
    );
    expect(mine.data.budget.recurringPayments).toEqual([
      { nextDueDate: apiDate('2030-01-07'), thisCycle: [] }
    ]);
  });

  it("refuses payments that aren't on the budget", async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();
    const theirs = await createPayment(other.token, other.budgetId, 'Theirs', '2030-01-31');

    const body = await skip(owner.token, owner.budgetId, [theirs.id]);

    expect(errorCode(body)).toBe('RECURRING_PAYMENT_NOT_FOUND');
  });

  it("refuses another user's budget", async () => {
    const owner = await createUserWithBudget();
    const other = await createUserWithBudget();
    const netflix = await createPayment(owner.token, owner.budgetId, 'Netflix', '2030-01-31');

    const body = await skip(other.token, owner.budgetId, [netflix.id]);

    expect(errorCode(body)).toBe('FORBIDDEN');
    const mine = await gql(
      `query { budget { recurringPayments { thisCycle { kind } } } }`,
      undefined,
      owner.token
    );
    expect(mine.data.budget.recurringPayments).toEqual([{ thisCycle: [] }]);
  });

  it('requires authentication', async () => {
    const { budgetId } = await createUserWithBudget();
    const body = await gql(SKIP, {
      input: { budgetId, recurringPaymentIds: [] }
    });
    expect(errorCode(body)).toBe('UNAUTHENTICATED');
  });
});

// 2030-01-26 and 2030-02-02 are Saturdays; the budget's choice starts as the next working day
describe('dates on a weekend', () => {
  beforeEach(setTodayBefore2030);
  afterEach(() => jest.useRealTimers());

  it('skips the dates that go out before until, wherever their weekend moves them', async () => {
    const { token, budgetId } = await createUserWithBudget();
    // Out on Monday 28 January, so not before it
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-26');
    // Out on Friday 1 February
    const rent = await createPayment(token, budgetId, 'Rent', '2030-02-02', {
      nonWorkingDay: 'BEFORE'
    });

    const body = await skip(token, budgetId, [gym.id], '2030-01-28');
    expect(byName(body.data.skipRecurringPayments.budget.recurringPayments).Gym).toMatchObject({
      nextDueDate: apiDate('2030-01-26'),
      thisCycle: []
    });

    const rentBody = await skip(token, budgetId, [rent.id], '2030-02-02');
    expect(byName(rentBody.data.skipRecurringPayments.budget.recurringPayments).Rent).toMatchObject(
      {
        nextDueDate: apiDate('2030-03-02'),
        thisCycle: [skipped('2030-02-02')]
      }
    );
  });

  it('leaves a date that goes out on payday or after for the new cycle', async () => {
    const { token, budgetId } = await createUserWithBudget();
    // Out on Monday 28 January, before payday
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-26');
    // Out on payday itself
    const rent = await createPayment(token, budgetId, 'Rent', '2030-02-02', {
      nonWorkingDay: 'BEFORE'
    });

    const body = await gql(
      START,
      {
        input: {
          budgetId,
          payday: '2030-02-01',
          paidIntoBalance: 0,
          leftOver: [
            { recurringPaymentId: gym.id, outcome: 'SKIPPED' },
            { recurringPaymentId: rent.id, outcome: 'SKIPPED' }
          ]
        }
      },
      token
    );

    expect(body.errors).toBeUndefined();
    const payments = byName(body.data.startPaydayCycle.budget.recurringPayments);
    expect(payments.Gym.nextDueDate).toBe(apiDate('2030-02-26'));
    expect(payments.Rent.nextDueDate).toBe(apiDate('2030-02-02'));
  });

  it('keeps a weekend payment that goes out on payday open, so it can still be undone', async () => {
    const { token, budgetId } = await createUserWithBudget();
    // Saturday 26 January goes out on Monday 28 January: payday itself
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-26');
    // Out on Friday 25 January, before payday
    const rent = await createPayment(token, budgetId, 'Rent', '2030-01-26', {
      nonWorkingDay: 'BEFORE'
    });
    await markPaid(token, budgetId, [gym.id, rent.id]);

    const body = await startCycle(token, budgetId, '2030-01-28', []);
    expect(body.errors).toBeUndefined();
    const payments = byName(body.data.startPaydayCycle.budget.recurringPayments);
    expect(payments.Gym.thisCycle).toEqual([paid('2030-01-26')]);
    expect(payments.Rent.thisCycle).toEqual([]);

    const undone = await markUnpaid(token, budgetId, [gym.id]);
    expect(byName(undone.data.markPaymentsUnpaid.budget.recurringPayments).Gym).toMatchObject({
      nextDueDate: apiDate('2030-01-26'),
      thisCycle: []
    });
  });

  it("goes by the budget's choice, which can be changed, unless a payment has its own", async () => {
    const { token, budgetId } = await createUserWithBudget();
    const gym = await createPayment(token, budgetId, 'Gym', '2030-01-26');
    const changed = await gql(
      `mutation ($id: ID!, $input: UpdateBudgetInput!) {
        updateBudget(id: $id, input: $input) { budget { nonWorkingDay } }
      }`,
      { id: budgetId, input: { nonWorkingDay: 'ON_DAY' } },
      token
    );
    expect(changed.data.updateBudget.budget.nonWorkingDay).toBe('ON_DAY');

    // Out on the Saturday itself now, so it's skipped before Monday
    const body = await skip(token, budgetId, [gym.id], '2030-01-28');
    expect(byName(body.data.skipRecurringPayments.budget.recurringPayments).Gym).toMatchObject({
      thisCycle: [skipped('2030-01-26')]
    });
  });
});

describe('starting a cycle with bank holidays', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
    process.env.BANK_HOLIDAYS_URL = '';
  });

  it('still starts when gov.uk is down, fetching the holidays before the transaction opens', async () => {
    resetBankHolidays();
    process.env.BANK_HOLIDAYS_URL = 'https://example.test/bank-holidays.json';
    const fetchMock = jest.fn().mockRejectedValue(new Error('down'));
    global.fetch = fetchMock as unknown as typeof fetch;
    const startSession = jest.spyOn(mongoose.connection, 'transaction');

    const { token, budgetId } = await createUserWithBudget({
      budget: {
        payday: {
          frequency: 'MONTHLY',
          type: 'SET_DAY',
          dayOfMonth: 1,
          bankHolidayRegion: 'SCOTLAND'
        }
      }
    });
    startSession.mockClear();
    const body = await startCycle(token, budgetId, '2030-02-01', []);

    expect(body.errors).toBeUndefined();
    expect(body.data.startPaydayCycle.success).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
    expect(fetchMock.mock.invocationCallOrder[0]).toBeLessThan(
      startSession.mock.invocationCallOrder[0]
    );
    startSession.mockRestore();
  });
});
