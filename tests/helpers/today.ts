import { gql as apiGql } from './index';

/*
 * Lets a test say what day it is for the API. Add this to the test file so the API's UK day follows:
 *   jest.mock('../../../utils/dates/recurrence', () => require('../../helpers/today').withToday());
 */
export const today: { override: Date | null } = { override: null };

export const withToday = () => {
  const actual = jest.requireActual('../../utils/dates/recurrence');
  return {
    ...actual,
    ukDay: (date?: Date) => (!date && today.override ? today.override : actual.ukDay(date))
  };
};

// Runs something as if it were the day given, YYYY-MM-DD
export const onDay = async <T>(day: string, run: () => Promise<T>) => {
  today.override = new Date(day);
  try {
    return await run();
  } finally {
    today.override = null;
  }
};

// The tests' paydays in 2030 are in the future today: it's after them for the API when one is started
export const gqlWithPaydaysOn: typeof apiGql = (query, variables, token, cookie) => {
  const { payday } = (variables?.input ?? {}) as { payday?: string };
  return payday?.startsWith('2030')
    ? onDay('2030-03-01', () => apiGql(query, variables, token, cookie))
    : apiGql(query, variables, token, cookie);
};
