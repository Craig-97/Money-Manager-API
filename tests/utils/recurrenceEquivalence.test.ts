import type { PaymentFrequency } from '../../constants/payment';
import {
  addDays,
  nextOccurrence,
  occurrence,
  occurrencesBefore,
  previousOccurrence,
  type Schedule
} from '../../utils/dates';

/*
 * The dates functions used to step through every date from the first payment on. They now work out
 * where to start, so these copies of the old versions check the answers haven't changed.
 */
const OLD_MAX_OCCURRENCES = 10_000;

const oldNextOccurrence = (
  { firstPaymentDate, frequency, lastPaymentDate }: Schedule,
  from: Date
) => {
  for (let k = 0; k < OLD_MAX_OCCURRENCES; k++) {
    const date = occurrence(firstPaymentDate, frequency, k);
    if (lastPaymentDate && date > lastPaymentDate) return null;
    if (date >= from) return date;
  }
  return null;
};

const oldPreviousOccurrence = ({ firstPaymentDate, frequency }: Schedule, date: Date) => {
  let previous: Date | null = null;
  for (let k = 0; k < OLD_MAX_OCCURRENCES; k++) {
    const next = occurrence(firstPaymentDate, frequency, k);
    if (next >= date) return previous;
    previous = next;
  }
  return previous;
};

const oldOccurrencesBefore = (schedule: Schedule, from: Date, until: Date) => {
  const dates: Date[] = [];
  for (
    let date = oldNextOccurrence(schedule, from);
    date && date < until;
    date = oldNextOccurrence(schedule, addDays(date, 1))
  ) {
    dates.push(date);
  }
  return dates;
};

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const iso = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;

const FREQUENCIES: PaymentFrequency[] = [
  'WEEKLY',
  'BIWEEKLY',
  'MONTHLY',
  'QUARTERLY',
  'BIANNUALLY',
  'ANNUALLY'
];

// Month ends, a leap day, and ordinary days, either side of leap years
const FIRST_DATES = [
  '2023-01-28',
  '2023-01-29',
  '2023-01-30',
  '2023-01-31',
  '2023-08-31',
  '2024-02-29',
  '2024-03-31',
  '2024-05-30',
  '2025-12-31',
  '2026-06-15',
  '2027-11-30',
  '2028-02-28'
];

// No end, an end on one of its dates or between them, and an end before it starts
const LAST_DATES = [null, '2024-02-29', '2025-03-01', '2027-12-31', '2022-01-01'];

// Before the first date, on it, and through and across leap years, each day for a while
const FROM_DATES = [
  ...Array.from({ length: 120 }, (_, i) => addDays(day('2022-12-01'), i * 3)),
  ...Array.from({ length: 200 }, (_, i) => addDays(day('2023-12-20'), i)),
  ...Array.from({ length: 80 }, (_, i) => addDays(day('2025-01-01'), i * 11)),
  ...Array.from({ length: 70 }, (_, i) => addDays(day('2027-12-20'), i)),
  day('2060-02-29'),
  day('2199-07-31'),
  day('2300-01-01'),
  // A time of day, as well as midnight
  new Date('2024-03-31T13:45:00Z'),
  new Date('2024-02-28T23:59:59Z')
];

const schedules: Schedule[] = FREQUENCIES.flatMap(frequency =>
  FIRST_DATES.flatMap(first =>
    LAST_DATES.map(last => ({
      firstPaymentDate: day(first),
      frequency,
      lastPaymentDate: last ? day(last) : null
    }))
  )
);

const describeSchedule = ({ firstPaymentDate, frequency, lastPaymentDate }: Schedule) =>
  `${frequency} from ${iso(firstPaymentDate)} to ${iso(lastPaymentDate ?? null) ?? 'no end'}`;

// Ranges inside a year, across leap days, and over a few years
const RANGES: [string, string][] = [
  ['2022-06-01', '2023-03-01'],
  ['2024-01-15', '2024-03-15'],
  ['2024-02-29', '2025-03-01'],
  ['2023-01-31', '2028-03-01'],
  ['2026-12-15', '2026-12-15'],
  ['2027-05-01', '2026-05-01']
];

describe('working out where to start gives the same dates as stepping from the first', () => {
  // One test for each frequency, so a failure says which schedule and date differ without the
  // hundreds of tests that one for every schedule would make
  it.each(FREQUENCIES)('%s', frequency => {
    const mismatches: string[] = [];
    let compared = 0;
    const compare = (what: string, actual: unknown, expected: unknown) => {
      compared += 1;
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push(
          `${what}: got ${JSON.stringify(actual)}, stepping from the first gives ${JSON.stringify(expected)}`
        );
      }
    };

    const forFrequency = schedules.filter(schedule => schedule.frequency === frequency);
    for (const schedule of forFrequency) {
      const name = describeSchedule(schedule);
      for (const from of FROM_DATES) {
        compare(
          `${name}, nextOccurrence from ${from.toISOString()}`,
          iso(nextOccurrence(schedule, from)),
          iso(oldNextOccurrence(schedule, from))
        );
        compare(
          `${name}, previousOccurrence from ${from.toISOString()}`,
          iso(previousOccurrence(schedule, from)),
          iso(oldPreviousOccurrence(schedule, from))
        );
      }
      for (const [from, until] of RANGES) {
        compare(
          `${name}, occurrencesBefore ${from} to ${until}`,
          occurrencesBefore(schedule, day(from), day(until)).map(iso),
          oldOccurrencesBefore(schedule, day(from), day(until)).map(iso)
        );
      }
    }

    expect(compared).toBe(forFrequency.length * (FROM_DATES.length * 2 + RANGES.length));
    expect(mismatches).toEqual([]);
  });

  it('agrees at the limit of how many dates a payment has', () => {
    const weekly: Schedule = { firstPaymentDate: day('2026-01-05'), frequency: 'WEEKLY' };
    const lastDate = occurrence(weekly.firstPaymentDate, weekly.frequency, OLD_MAX_OCCURRENCES - 1);
    for (const from of [addDays(lastDate, -1), lastDate, addDays(lastDate, 1)]) {
      expect(iso(nextOccurrence(weekly, from))).toBe(iso(oldNextOccurrence(weekly, from)));
      expect(iso(previousOccurrence(weekly, from))).toBe(iso(oldPreviousOccurrence(weekly, from)));
    }
    const tail = (dates: Date[]) => dates.slice(-3).map(iso);
    expect(tail(occurrencesBefore(weekly, addDays(lastDate, -30), day('9999-12-31')))).toEqual(
      tail(oldOccurrencesBefore(weekly, addDays(lastDate, -30), day('9999-12-31')))
    );
  });

  it('agrees for a day that is not a date', () => {
    const monthly: Schedule = { firstPaymentDate: day('2024-01-31'), frequency: 'MONTHLY' };
    const invalid = new Date('not a date');
    expect(iso(nextOccurrence(monthly, invalid))).toBe(iso(oldNextOccurrence(monthly, invalid)));
    expect(iso(previousOccurrence(monthly, invalid))).toBe(
      iso(oldPreviousOccurrence(monthly, invalid))
    );
    expect(occurrencesBefore(monthly, invalid, day('2025-01-01'))).toEqual([]);
  });
});

/*
 * Work is counted rather than timed, so a busy machine can't fail it: each month-based date is two
 * Date.UTC calls (the month's length, then the day), so work in line with the dates is a few calls
 * each, where stepping from the first date for each one is thousands.
 */
describe('a long range of dates', () => {
  // Counts without keeping each call's arguments, and gives up past a limit, so stepping from the
  // first date for every one fails the test rather than running for minutes
  const COUNT_LIMIT = 1_000_000;
  const LIMIT_MESSAGE = 'Far more work than the dates need';
  const countUtcCalls = (run: () => unknown) => {
    const original = Date.UTC;
    let calls = 0;
    Date.UTC = ((...args: Parameters<typeof Date.UTC>) => {
      if (++calls > COUNT_LIMIT) throw new Error(LIMIT_MESSAGE);
      return original(...args);
    }) as typeof Date.UTC;
    try {
      run();
    } catch (error) {
      // Over the limit: the count says so. Anything else is a real failure.
      if (!(error instanceof Error) || error.message !== LIMIT_MESSAGE) throw error;
    } finally {
      Date.UTC = original;
    }
    return calls;
  };

  const monthly: Schedule = { firstPaymentDate: day('2026-01-31'), frequency: 'MONTHLY' };

  it('lists them with work in line with how many there are', () => {
    let dates: Date[] = [];
    const calls = countUtcCalls(() => {
      dates = occurrencesBefore(monthly, day('2026-01-01'), day('2826-01-01'));
    });
    expect(dates).toHaveLength(800 * 12);
    expect(calls).toBeLessThanOrEqual(2 * dates.length + 10);
  });

  it('finds a date far from the first without stepping through those between', () => {
    expect(countUtcCalls(() => nextOccurrence(monthly, day('2700-06-15')))).toBeLessThanOrEqual(10);
    expect(countUtcCalls(() => previousOccurrence(monthly, day('2700-06-15')))).toBeLessThanOrEqual(
      10
    );
  });

  it('stops at the most dates a payment has, however far ahead the range goes', () => {
    const weekly: Schedule = { firstPaymentDate: day('2026-01-05'), frequency: 'WEEKLY' };
    expect(occurrencesBefore(weekly, day('2026-01-05'), day('9999-12-31'))).toHaveLength(
      OLD_MAX_OCCURRENCES
    );
  });
});
