import mongoose from 'mongoose';
import {
  setupTestApp,
  teardownTestApp,
  clearDatabase,
  gql,
  errorCode,
  createUserWithBudget,
  Variables
} from '../../helpers';
import { onDay } from '../../helpers/today';
import { resetBankHolidays } from '../../../utils/payday/bankHolidays';

// Lets the tests for a schedule changed partway through a cycle say what day it is
jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());

beforeAll(setupTestApp);
afterAll(teardownTestApp);
beforeEach(clearDatabase);

const FIELDS =
  'id frequency type dayOfMonth weekday firstPayDate bankHolidayRegion overrides { for date }';
const UNKNOWN = '507f1f77bcf86cd799439011';
const PAYDAY = { frequency: 'MONTHLY', type: 'SET_DAY', dayOfMonth: 25 };

const CREATE_BUDGET = `mutation ($input: CreateBudgetInput!) {
  createBudget(input: $input) { success budget { payday { ${FIELDS} } } }
}`;

// A payday is set up alongside its budget, so this registers a user and makes the budget with one
const makePayday = async (extra: Variables = {}) => {
  const { token } = await createUserWithBudget({ withBudget: false });
  const body = await gql(
    CREATE_BUDGET,
    { input: { bankBalance: 1, monthlyIncome: 1, payday: { ...PAYDAY, ...extra } } },
    token
  );
  return { token, body };
};

// A user with a budget and a payday, and that payday's id
const withPayday = async () => {
  const { token } = await createUserWithBudget({ budget: { payday: PAYDAY } });
  const body = await gql(`query { budget { payday { id } } }`, undefined, token);
  return { token, id: body.data.budget.payday.id as string };
};

describe('payday on createBudget', () => {
  it('creates a payday and links it to the budget', async () => {
    const { token, body } = await makePayday({
      firstPayDate: '2030-01-25',
      bankHolidayRegion: 'SCOTLAND'
    });
    expect(body.errors).toBeUndefined();
    const { payday } = body.data.createBudget.budget;
    expect(payday).toMatchObject({
      frequency: 'MONTHLY',
      type: 'SET_DAY',
      dayOfMonth: 25,
      weekday: null,
      firstPayDate: '2030-01-25',
      bankHolidayRegion: 'SCOTLAND',
      overrides: []
    });
    const read = await gql(`query { budget { id payday { ${FIELDS} } } }`, undefined, token);
    expect(read.data.budget.payday).toEqual(payday);
  });

  it('rejects an invalid firstPayDate format', async () => {
    const { body } = await makePayday({ firstPayDate: '25/01/2030' });
    expect(errorCode(body)).toBe('BAD_USER_INPUT');
    expect(body.errors?.[0].message).toMatch(/YYYY-MM-DD/);
  });

  it('rejects a dayOfMonth out of range', async () => {
    const { body } = await makePayday({ dayOfMonth: 40 });
    expect(body.errors).toBeDefined();
    expect(await mongoose.model('Payday').countDocuments()).toBe(0);
  });
});

describe('updatePayday', () => {
  const UPDATE = `mutation ($id: ID!, $input: PaydayInput!) {
    updatePayday(id: $id, input: $input) { success payday { ${FIELDS} } }
  }`;

  it('updates the payday', async () => {
    const { token, id } = await withPayday();
    const body = await gql(
      UPDATE,
      {
        id,
        input: { frequency: 'WEEKLY', type: 'SET_WEEKDAY', weekday: 'FRIDAY' }
      },
      token
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.updatePayday.payday).toMatchObject({
      frequency: 'WEEKLY',
      type: 'SET_WEEKDAY',
      weekday: 'FRIDAY',
      dayOfMonth: 25
    });
  });

  it('returns PAYDAY_NOT_FOUND for an unknown id', async () => {
    const { token } = await createUserWithBudget();
    const body = await gql(
      UPDATE,
      { id: UNKNOWN, input: { frequency: 'WEEKLY', type: 'LAST_DAY' } },
      token
    );
    expect(errorCode(body)).toBe('PAYDAY_NOT_FOUND');
  });

  it('returns PAYDAY_NOT_FOUND for another users payday', async () => {
    const owner = await withPayday();
    const other = await createUserWithBudget();
    const body = await gql(
      UPDATE,
      { id: owner.id, input: { frequency: 'WEEKLY', type: 'LAST_DAY' } },
      other.token
    );
    expect(errorCode(body)).toBe('PAYDAY_NOT_FOUND');
  });
});

describe('setPaydayOverride', () => {
  const SET = `mutation ($id: ID!, $for: String!, $date: String) {
    setPaydayOverride(id: $id, for: $for, date: $date) { success payday { ${FIELDS} } }
  }`;
  const inDays = (days: number) =>
    new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  it('starts with no overrides', async () => {
    const { token } = await withPayday();
    const body = await gql(
      `query { budget { payday { overrides { for date } } } }`,
      undefined,
      token
    );
    expect(body.data.budget.payday.overrides).toEqual([]);
  });

  it('moves one payday', async () => {
    const { token, id } = await withPayday();
    const body = await gql(SET, { id, for: inDays(20), date: inDays(13) }, token);
    expect(body.errors).toBeUndefined();
    expect(body.data.setPaydayOverride.payday.overrides).toEqual([
      { for: inDays(20), date: inDays(13) }
    ]);
  });

  it('replaces an earlier move of the same payday', async () => {
    const { token, id } = await withPayday();
    await gql(SET, { id, for: inDays(20), date: inDays(13) }, token);
    const body = await gql(SET, { id, for: inDays(20), date: inDays(15) }, token);
    expect(body.data.setPaydayOverride.payday.overrides).toEqual([
      { for: inDays(20), date: inDays(15) }
    ]);
  });

  it('puts the payday back when no date is given', async () => {
    const { token, id } = await withPayday();
    await gql(SET, { id, for: inDays(20), date: inDays(13) }, token);
    const body = await gql(SET, { id, for: inDays(20) }, token);
    expect(body.data.setPaydayOverride.payday.overrides).toEqual([]);
  });

  it('keeps a move for each of several paydays, soonest first', async () => {
    const { token, id } = await withPayday();
    await gql(SET, { id, for: inDays(50), date: inDays(45) }, token);
    const body = await gql(SET, { id, for: inDays(20), date: inDays(13) }, token);
    expect(body.data.setPaydayOverride.payday.overrides.map((o: { for: string }) => o.for)).toEqual(
      [inDays(20), inDays(50)]
    );
  });

  it('forgets moves for paydays that have passed', async () => {
    const { token, id } = await withPayday();
    await mongoose
      .model('Payday')
      .updateOne({ _id: id }, { overrides: [{ for: inDays(-10), date: inDays(-12) }] });
    const body = await gql(SET, { id, for: inDays(20), date: inDays(13) }, token);
    expect(body.data.setPaydayOverride.payday.overrides).toEqual([
      { for: inDays(20), date: inDays(13) }
    ]);
  });

  it('rejects dates that are not real', async () => {
    const { token, id } = await withPayday();
    expect(errorCode(await gql(SET, { id, for: '2030-02-30', date: '2030-02-10' }, token))).toBe(
      'PAYDAY_OVERRIDE_INVALID'
    );
    expect(errorCode(await gql(SET, { id, for: inDays(20), date: '17/12/2030' }, token))).toBe(
      'PAYDAY_OVERRIDE_INVALID'
    );
  });

  it('returns PAYDAY_NOT_FOUND for an unknown id', async () => {
    const { token } = await createUserWithBudget();
    const body = await gql(SET, { id: UNKNOWN, for: inDays(20), date: inDays(13) }, token);
    expect(errorCode(body)).toBe('PAYDAY_NOT_FOUND');
  });

  it('returns PAYDAY_NOT_FOUND for another users payday', async () => {
    const { id } = await withPayday();
    const other = await createUserWithBudget();
    const body = await gql(SET, { id, for: inDays(20), date: inDays(13) }, other.token);
    expect(errorCode(body)).toBe('PAYDAY_NOT_FOUND');
  });

  it('survives updating the payday rule', async () => {
    const { token, id } = await withPayday();
    await gql(SET, { id, for: inDays(20), date: inDays(13) }, token);
    const body = await gql(
      `mutation ($id: ID!, $input: PaydayInput!) {
        updatePayday(id: $id, input: $input) { payday { overrides { for date } } }
      }`,
      { id, input: { frequency: 'MONTHLY', type: 'LAST_DAY' } },
      token
    );
    expect(body.data.updatePayday.payday.overrides).toHaveLength(1);
  });
});

describe('a schedule changed partway through a cycle', () => {
  const UPDATE = `mutation ($id: ID!, $input: PaydayInput!) {
    updatePayday(id: $id, input: $input) { payday { scheduleChange { on lastPayday } } }
  }`;
  const LAST_DAY = { frequency: 'MONTHLY', type: 'LAST_DAY' };
  const setDay = (dayOfMonth: number) => ({ frequency: 'MONTHLY', type: 'SET_DAY', dayOfMonth });

  // A budget paid on the last working day, with its cycle started on the day given
  const startedOn = async (day: string, payday: Variables = LAST_DAY) => {
    const { token } = await createUserWithBudget({ budget: { payday } });
    const body = await gql(`query { budget { id payday { id } } }`, undefined, token);
    const { budget } = body.data;
    await mongoose.model('Budget').updateOne({ _id: budget.id }, { cycleStartedOn: new Date(day) });
    return { token, id: budget.payday.id as string };
  };

  const change = async (
    { token, id }: { token: string; id: string },
    { on, input }: { on: string; input: Variables }
  ) => {
    const body = await onDay(on, () => gql(UPDATE, { id, input }, token));
    expect(body.errors).toBeUndefined();
    return body.data.updatePayday.payday.scheduleChange;
  };

  it('is null until the schedule changes', async () => {
    const { token } = await withPayday();
    const body = await gql(
      `query { budget { payday { scheduleChange { on lastPayday } } } }`,
      undefined,
      token
    );
    expect(body.data.budget.payday.scheduleChange).toBeNull();
  });

  it("keeps the old schedule's last payday", async () => {
    const budget = await startedOn('2026-11-30');
    expect(await change(budget, { on: '2026-12-22', input: setDay(15) })).toEqual({
      on: '2026-12-22',
      lastPayday: '2026-11-30'
    });
  });

  it('keeps it through more changes, on the same day or later', async () => {
    const budget = await startedOn('2026-11-30');
    await change(budget, { on: '2026-12-21', input: setDay(22) });
    // The 22nd was a payday for a moment, but its cycle was never started
    await change(budget, { on: '2026-12-22', input: setDay(20) });
    expect(await change(budget, { on: '2026-12-22', input: LAST_DAY })).toEqual({
      on: '2026-12-22',
      lastPayday: '2026-11-30'
    });
  });

  it("counts today's payday only once its cycle is started", async () => {
    const waiting = await startedOn('2026-11-30');
    expect(await change(waiting, { on: '2026-12-31', input: setDay(15) })).toMatchObject({
      lastPayday: '2026-11-30'
    });
    const started = await startedOn('2026-12-31');
    expect(await change(started, { on: '2026-12-31', input: setDay(15) })).toMatchObject({
      lastPayday: '2026-12-31'
    });
  });

  it('keeps a payday whose cycle is still to be started, so its pay is still asked about', async () => {
    const budget = await startedOn('2026-10-30');
    expect(await change(budget, { on: '2026-12-02', input: setDay(15) })).toMatchObject({
      lastPayday: '2026-11-30'
    });
  });

  it('finds a yearly payday most of a year back', async () => {
    const budget = await startedOn('2026-01-30', {
      frequency: 'ANNUAL',
      type: 'LAST_DAY',
      firstPayDate: '2026-01-30'
    });
    expect(await change(budget, { on: '2026-12-22', input: LAST_DAY })).toMatchObject({
      lastPayday: '2026-01-30'
    });
  });

  it('uses the start of the cycle when the bank holidays are missing', async () => {
    // St Andrew's Day moves Scotland's payday from Mon 30 to Fri 27 Nov; the tests have no list
    resetBankHolidays();
    const budget = await startedOn('2026-11-27', { ...LAST_DAY, bankHolidayRegion: 'SCOTLAND' });
    expect(await change(budget, { on: '2026-12-22', input: setDay(15) })).toMatchObject({
      lastPayday: '2026-11-27'
    });
  });
});
