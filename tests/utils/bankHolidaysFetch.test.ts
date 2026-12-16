import type { NonWorkingDay } from '../../constants/payment/nonWorkingDay';

// gov.uk is never reached: every request goes to a mocked fetch
const mockWarn = jest.fn();
jest.mock('../../utils/logger', () => ({
  logger: { warn: mockWarn, info: jest.fn(), error: jest.fn() }
}));

const URL_FOR_TESTS = 'https://holidays.test/bank-holidays.json';
const realFetch = global.fetch;
const savedUrl = process.env.BANK_HOLIDAYS_URL;

const GOV_UK = {
  'england-and-wales': { events: [{ date: '2030-12-25' }, { date: '2030-12-26' }] },
  scotland: { events: [{ date: '2030-01-02' }, { date: '2030-12-25' }] },
  'northern-ireland': { events: [{ date: '2030-07-12' }] }
};

const reply = (body: unknown, init: { ok?: boolean; status?: number } = {}) =>
  ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => body
  }) as Response;

// A fresh copy of the module each time, because it keeps what it fetched
const load = () => {
  let loaded!: typeof import('../../utils/payday/bankHolidays');
  jest.isolateModules(() => {
    loaded = require('../../utils/payday/bankHolidays');
  });
  return loaded;
};

let fetchMock: jest.Mock;
let now: jest.SpyInstance;
let clock: number;

beforeEach(() => {
  mockWarn.mockClear();
  process.env.BANK_HOLIDAYS_URL = URL_FOR_TESTS;
  fetchMock = jest.fn().mockResolvedValue(reply(GOV_UK));
  global.fetch = fetchMock as unknown as typeof fetch;
  clock = Date.parse('2030-06-01T09:00:00Z');
  now = jest.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  now.mockRestore();
});

afterAll(() => {
  global.fetch = realFetch;
  if (savedUrl === undefined) delete process.env.BANK_HOLIDAYS_URL;
  else process.env.BANK_HOLIDAYS_URL = savedUrl;
});

const HOURS = 60 * 60 * 1000;

describe('fetchBankHolidays', () => {
  it('reads the region’s dates from the configured address', async () => {
    const holidays = await load().fetchBankHolidays('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(URL_FOR_TESTS);
    expect([...holidays].sort()).toEqual(['2030-01-02', '2030-12-25']);
  });

  it('picks the right list for each region', async () => {
    const { fetchBankHolidays } = load();
    expect([...(await fetchBankHolidays('ENGLAND_AND_WALES'))]).toEqual([
      '2030-12-25',
      '2030-12-26'
    ]);
    expect([...(await fetchBankHolidays('NORTHERN_IRELAND'))]).toEqual(['2030-07-12']);
  });

  it('gives no dates for a region the response leaves out', async () => {
    fetchMock.mockResolvedValue(reply({ scotland: GOV_UK.scotland }));
    expect((await load().fetchBankHolidays('NORTHERN_IRELAND')).size).toBe(0);
  });

  it('gives no dates for a response with no lists at all', async () => {
    fetchMock.mockResolvedValue(reply({}));
    expect((await load().fetchBankHolidays('SCOTLAND')).size).toBe(0);
  });

  it('does not ask when the address is empty', async () => {
    process.env.BANK_HOLIDAYS_URL = '';
    expect((await load().fetchBankHolidays('SCOTLAND')).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws when gov.uk answers with an error status', async () => {
    fetchMock.mockResolvedValue(reply({}, { ok: false, status: 503 }));
    await expect(load().fetchBankHolidays('SCOTLAND')).rejects.toThrow(
      'Bank holidays request failed: 503'
    );
  });

  it('throws when it can’t be reached', async () => {
    fetchMock.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
    await expect(load().fetchBankHolidays('SCOTLAND')).rejects.toThrow('ENOTFOUND');
  });

  it('throws when the answer isn’t JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      }
    });
    await expect(load().fetchBankHolidays('SCOTLAND')).rejects.toThrow(SyntaxError);
  });
});

describe('bankHolidaysFor', () => {
  it('has no holidays, and asks for none, without a region', async () => {
    const { bankHolidaysFor } = load();
    expect((await bankHolidaysFor(null)).size).toBe(0);
    expect((await bankHolidaysFor(undefined)).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches once and serves every region from that copy', async () => {
    const { bankHolidaysFor } = load();
    expect((await bankHolidaysFor('SCOTLAND')).has('2030-01-02')).toBe(true);
    expect((await bankHolidaysFor('ENGLAND_AND_WALES')).has('2030-12-26')).toBe(true);
    expect((await bankHolidaysFor('NORTHERN_IRELAND')).has('2030-07-12')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the copy for twelve hours', async () => {
    const { bankHolidaysFor } = load();
    await bankHolidaysFor('SCOTLAND');
    clock += 12 * HOURS;
    await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks again once the copy is more than twelve hours old, and uses the new answer', async () => {
    const { bankHolidaysFor } = load();
    await bankHolidaysFor('SCOTLAND');
    clock += 12 * HOURS + 1;
    fetchMock.mockResolvedValue(reply({ scotland: { events: [{ date: '2030-08-05' }] } }));
    const holidays = await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([...holidays]).toEqual(['2030-08-05']);
  });

  it('carries on without holidays, and says so, when gov.uk is down on the first try', async () => {
    fetchMock.mockRejectedValue(new Error('down'));
    const holidays = await load().bankHolidaysFor('SCOTLAND');
    expect(holidays.size).toBe(0);
    expect(mockWarn).toHaveBeenCalledWith(
      { err: expect.objectContaining({ message: 'down' }) },
      'Could not load bank holidays'
    );
  });

  it('carries on without holidays when gov.uk answers with an error status', async () => {
    fetchMock.mockResolvedValue(reply({}, { ok: false, status: 500 }));
    expect((await load().bankHolidaysFor('SCOTLAND')).size).toBe(0);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('serves the last good copy when a refresh fails after it has gone stale', async () => {
    const { bankHolidaysFor } = load();
    await bankHolidaysFor('SCOTLAND');
    clock += 13 * HOURS;
    fetchMock.mockRejectedValue(new Error('down'));
    const holidays = await bankHolidaysFor('SCOTLAND');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(holidays.has('2030-01-02')).toBe(true);
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });

  it('serves a stale copy for another region too when a refresh fails', async () => {
    const { bankHolidaysFor } = load();
    await bankHolidaysFor('SCOTLAND');
    clock += 24 * HOURS;
    fetchMock.mockResolvedValue(reply({}, { ok: false, status: 502 }));
    expect((await bankHolidaysFor('ENGLAND_AND_WALES')).has('2030-12-25')).toBe(true);
  });

  it('recovers on the next success after a failure', async () => {
    const { bankHolidaysFor } = load();
    fetchMock.mockRejectedValueOnce(new Error('down'));
    expect((await bankHolidaysFor('SCOTLAND')).size).toBe(0);
    // Whenever gov.uk is next tried, a good answer is used
    clock += 13 * HOURS;
    expect((await bankHolidaysFor('SCOTLAND')).has('2030-01-02')).toBe(true);
  });

  it('does not let one region’s lookup change another’s dates', async () => {
    const { bankHolidaysFor } = load();
    const scotland = await bankHolidaysFor('SCOTLAND');
    const england = await bankHolidaysFor('ENGLAND_AND_WALES');
    expect(scotland.has('2030-12-26')).toBe(false);
    expect(england.has('2030-01-02')).toBe(false);
  });
});

describe('moving payments with bank holidays', () => {
  it('moves a payment off a bank holiday that came from the fetched list', async () => {
    const { budgetMoves, goesOutOn } = (() => {
      let loaded!: typeof import('../../utils/payday/nonWorkingDays');
      jest.isolateModules(() => {
        loaded = require('../../utils/payday/nonWorkingDays');
      });
      return loaded;
    })();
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
