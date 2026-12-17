import type { NonWorkingDay } from '../../constants/payment/nonWorkingDay';
import {
  bankHolidaysFor,
  FETCH_TIMEOUT_MS,
  resetBankHolidays,
  RETRY_AFTER_MS
} from '../../utils/payday/bankHolidays';
import { budgetMoves, goesOutOn } from '../../utils/payday/nonWorkingDays';

// gov.uk is never reached: every request goes to a mocked fetch
const mockWarn = jest.fn();
jest.mock('../../utils/logger', () => ({
  logger: { warn: (...args: unknown[]) => mockWarn(...args), info: jest.fn(), error: jest.fn() }
}));

const URL_FOR_TESTS = 'https://holidays.test/bank-holidays.json';
const realFetch = global.fetch;
const savedUrl = process.env.BANK_HOLIDAYS_URL;

const GOV_UK = {
  'england-and-wales': { events: [{ date: '2030-12-25' }, { date: '2030-12-26' }] },
  scotland: { events: [{ date: '2030-01-02' }, { date: '2030-12-25' }] },
  'northern-ireland': { events: [{ date: '2030-07-12' }] }
};

type Fetch = typeof fetch;

const reply = (body: unknown, init: { ok?: boolean; status?: number } = {}) =>
  ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body
  }) as Response;

// A fetch that never answers, but gives up when told to, as a real one does
const hang: Fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });

let fetchMock: jest.Mock;

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(Date.parse('2030-06-01T09:00:00Z'));
  mockWarn.mockClear();
  process.env.BANK_HOLIDAYS_URL = URL_FOR_TESTS;
  fetchMock = jest.fn().mockResolvedValue(reply(GOV_UK));
  global.fetch = fetchMock as unknown as Fetch;
  resetBankHolidays();
});

afterEach(() => {
  jest.useRealTimers();
});

afterAll(() => {
  global.fetch = realFetch;
  if (savedUrl === undefined) delete process.env.BANK_HOLIDAYS_URL;
  else process.env.BANK_HOLIDAYS_URL = savedUrl;
});

const HOURS = 60 * 60 * 1000;

describe('bankHolidaysFor', () => {
  it('has no holidays, and asks for none, without a region', async () => {
    expect((await bankHolidaysFor(null)).size).toBe(0);
    expect((await bankHolidaysFor(undefined)).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not ask when the address is empty', async () => {
    process.env.BANK_HOLIDAYS_URL = '';
    expect((await bankHolidaysFor('SCOTLAND')).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads the region’s dates from the configured address, once for every region', async () => {
    const scotland = await bankHolidaysFor('SCOTLAND');
    const england = await bankHolidaysFor('ENGLAND_AND_WALES');
    const ireland = await bankHolidaysFor('NORTHERN_IRELAND');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(URL_FOR_TESTS);
    expect([...scotland].sort()).toEqual(['2030-01-02', '2030-12-25']);
    expect([...england]).toEqual(['2030-12-25', '2030-12-26']);
    expect([...ireland]).toEqual(['2030-07-12']);
    // One region's lookup doesn't change another's dates
    expect(scotland.has('2030-12-26')).toBe(false);
    expect(england.has('2030-01-02')).toBe(false);
  });

  it('gives no dates for a region the response leaves out', async () => {
    fetchMock.mockResolvedValue(reply({ scotland: GOV_UK.scotland }));
    expect((await bankHolidaysFor('NORTHERN_IRELAND')).size).toBe(0);
  });

  it('gives no dates for a response with no lists at all', async () => {
    fetchMock.mockResolvedValue(reply({}));
    expect((await bankHolidaysFor('SCOTLAND')).size).toBe(0);
  });

  it('shares one request between callers at the same time', async () => {
    const results = await Promise.all([
      bankHolidaysFor('SCOTLAND'),
      bankHolidaysFor('SCOTLAND'),
      bankHolidaysFor('ENGLAND_AND_WALES')
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...results[0]].sort()).toEqual(['2030-01-02', '2030-12-25']);
    expect([...results[2]]).toEqual(['2030-12-25', '2030-12-26']);
  });

  it('keeps the copy for twelve hours', async () => {
    await bankHolidaysFor('SCOTLAND');
    jest.advanceTimersByTime(12 * HOURS);
    await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks again once the copy is more than twelve hours old, and uses the new answer', async () => {
    await bankHolidaysFor('SCOTLAND');
    jest.advanceTimersByTime(12 * HOURS + 1);
    fetchMock.mockResolvedValue(reply({ scotland: { events: [{ date: '2030-08-05' }] } }));
    const holidays = await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([...holidays]).toEqual(['2030-08-05']);
  });

  it('gives up on a slow request after 3 seconds and carries on without holidays', async () => {
    fetchMock.mockImplementation(hang);
    let done = false;
    const result = bankHolidaysFor('SCOTLAND').then(holidays => {
      done = true;
      return holidays;
    });

    await jest.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect((await result).size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('carries on without holidays, and says so, when gov.uk can’t be reached on the first try', async () => {
    fetchMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    const holidays = await bankHolidaysFor('SCOTLAND');
    expect(holidays.size).toBe(0);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'getaddrinfo ENOTFOUND' }) },
      'Could not load bank holidays'
    );
  });

  it('carries on without holidays when gov.uk answers with an error status', async () => {
    fetchMock.mockResolvedValue(reply({}, { ok: false, status: 503 }));
    expect((await bankHolidaysFor('SCOTLAND')).size).toBe(0);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'Bank holidays request failed: 503' }) },
      'Could not load bank holidays'
    );
  });

  it('carries on without holidays when the answer isn’t JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      }
    });
    expect((await bankHolidaysFor('SCOTLAND')).size).toBe(0);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: expect.any(SyntaxError) },
      'Could not load bank holidays'
    );
  });

  it('does not ask again on every request after a failure', async () => {
    fetchMock.mockRejectedValue(new Error('down'));

    await bankHolidaysFor('SCOTLAND');
    await bankHolidaysFor('SCOTLAND');
    await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(RETRY_AFTER_MS + 1);
    await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves the last good copy, for any region, when a refresh fails after it has gone stale', async () => {
    await bankHolidaysFor('SCOTLAND');
    jest.advanceTimersByTime(13 * HOURS);
    fetchMock.mockRejectedValue(new Error('down'));
    const holidays = await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([...holidays].sort()).toEqual(['2030-01-02', '2030-12-25']);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('recovers on the next success after a failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect((await bankHolidaysFor('SCOTLAND')).size).toBe(0);
    // Whenever gov.uk is next tried, a good answer is used
    jest.advanceTimersByTime(13 * HOURS);
    expect((await bankHolidaysFor('SCOTLAND')).has('2030-01-02')).toBe(true);
  });
});

describe('moving payments with bank holidays', () => {
  it('moves a payment off a bank holiday that came from the fetched list', async () => {
    // 2030-12-25 is a Wednesday; Boxing Day is the Thursday
    const moves = await budgetMoves(
      { nonWorkingDay: null as unknown as NonWorkingDay },
      { bankHolidayRegion: 'SCOTLAND' }
    );
    expect(moves.rule).toBe('NEXT');
    expect(goesOutOn(new Date('2030-12-25T00:00:00Z'), moves).toISOString().slice(0, 10)).toBe(
      '2030-12-26'
    );
    // Without a region, Christmas Day is an ordinary Wednesday
    const none = await budgetMoves({ nonWorkingDay: null as unknown as NonWorkingDay }, null);
    expect(goesOutOn(new Date('2030-12-25T00:00:00Z'), none).toISOString().slice(0, 10)).toBe(
      '2030-12-25'
    );
  });
});
