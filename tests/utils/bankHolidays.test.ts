import {
  bankHolidaysFor,
  FETCH_TIMEOUT_MS,
  resetBankHolidays,
  RETRY_AFTER_MS
} from '../../utils/payday/bankHolidays';

const DATA = { scotland: { events: [{ date: '2030-01-02' }] } };
const realFetch = global.fetch;

type Fetch = typeof fetch;
const respond = (data: unknown = DATA) =>
  Promise.resolve({ ok: true, json: () => Promise.resolve(data) } as Response);

// A fetch that never answers, but gives up when told to, as a real one does
const hang: Fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });

const useFetch = (impl: Fetch) => {
  const mock = jest.fn(impl);
  global.fetch = mock as unknown as Fetch;
  return mock;
};

beforeEach(() => {
  jest.useFakeTimers();
  process.env.BANK_HOLIDAYS_URL = 'https://example.test/bank-holidays.json';
  resetBankHolidays();
});

afterEach(() => {
  jest.useRealTimers();
  process.env.BANK_HOLIDAYS_URL = '';
  global.fetch = realFetch;
});

describe('bankHolidaysFor', () => {
  it('gives up on a slow request after 3 seconds and carries on without holidays', async () => {
    const mock = useFetch(hang);
    let done = false;
    const result = bankHolidaysFor('SCOTLAND').then(holidays => {
      done = true;
      return holidays;
    });

    await jest.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await jest.advanceTimersByTimeAsync(1);

    expect((await result).size).toBe(0);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('shares one request between callers at the same time', async () => {
    const mock = useFetch(() => respond());

    const results = await Promise.all([
      bankHolidaysFor('SCOTLAND'),
      bankHolidaysFor('SCOTLAND'),
      bankHolidaysFor('ENGLAND_AND_WALES')
    ]);

    expect(mock).toHaveBeenCalledTimes(1);
    expect([...results[0]]).toEqual(['2030-01-02']);
    expect(results[2].size).toBe(0);
  });

  it('does not ask again on every request after a failure', async () => {
    const mock = useFetch(() => Promise.reject(new Error('down')));

    await bankHolidaysFor('SCOTLAND');
    await bankHolidaysFor('SCOTLAND');
    await bankHolidaysFor('SCOTLAND');
    expect(mock).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(RETRY_AFTER_MS + 1);
    await bankHolidaysFor('SCOTLAND');
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it('keeps serving the last good list when a refresh fails', async () => {
    const mock = useFetch(() => respond());
    await bankHolidaysFor('SCOTLAND');

    // Half a day on the copy is stale, and gov.uk is down
    jest.advanceTimersByTime(13 * 60 * 60 * 1000);
    mock.mockImplementation(() => Promise.reject(new Error('down')));
    const holidays = await bankHolidaysFor('SCOTLAND');

    expect(mock).toHaveBeenCalledTimes(2);
    expect([...holidays]).toEqual(['2030-01-02']);
  });

  it('uses the kept copy without asking again', async () => {
    const mock = useFetch(() => respond());
    await bankHolidaysFor('SCOTLAND');
    await bankHolidaysFor('SCOTLAND');
    expect(mock).toHaveBeenCalledTimes(1);
  });
});
