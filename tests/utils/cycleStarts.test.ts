import { PayFrequency, PaydayType } from '../../constants/payday';
import type { Payday } from '../../models/payday/Payday';
import { fromIsoDay, toIsoDay } from '../../utils/dates';
import { payCycleStarts } from '../../utils/payday';

const payday = (fields: Partial<Payday> = {}) =>
  ({
    frequency: PayFrequency.MONTHLY,
    type: PaydayType.LAST_DAY,
    overrides: [],
    ...fields
  }) as unknown as Payday;

const starts = (
  from: string,
  to: string,
  { kept = [], schedule = payday() }: { kept?: string[]; schedule?: Payday | null } = {}
) =>
  payCycleStarts({
    kept: kept.map(fromIsoDay),
    payday: schedule,
    holidays: new Set(['2026-12-25']),
    from: fromIsoDay(from),
    to: fromIsoDay(to)
  }).map(toIsoDay);

describe('payCycleStarts', () => {
  it('goes from the cycle the first day falls in to the current one', () => {
    expect(starts('2026-10-20', '2027-01-01')).toEqual([
      '2026-09-30',
      '2026-10-30',
      '2026-11-30',
      '2026-12-31'
    ]);
  });

  it('starts a new cycle on payday itself', () => {
    expect(starts('2026-12-01', '2026-12-30')).toEqual(['2026-11-30']);
    expect(starts('2026-12-01', '2026-12-31')).toEqual(['2026-11-30', '2026-12-31']);
  });

  it('uses the last working day of the month when no payday is saved', () => {
    expect(starts('2026-11-05', '2026-12-01', { schedule: null })).toEqual([
      '2026-10-30',
      '2026-11-30'
    ]);
  });

  it('follows a payday the user moved, and weekly pay', () => {
    const moved = payday({ overrides: [{ for: '2026-11-30', date: '2026-11-27' }] });
    expect(starts('2026-11-05', '2026-12-01', { schedule: moved })).toEqual([
      '2026-10-30',
      '2026-11-27'
    ]);
    const weekly = payday({
      frequency: PayFrequency.WEEKLY,
      type: PaydayType.SET_DAY,
      firstPayDate: '2026-12-04'
    });
    // Christmas Day is a Friday, so pay comes the day before
    expect(starts('2026-12-12', '2026-12-27', { schedule: weekly })).toEqual([
      '2026-12-11',
      '2026-12-18',
      '2026-12-24'
    ]);
  });

  it('keeps the paydays that were started, and adds any missed since', () => {
    // Paid on the 28th then, whatever the schedule says now
    const kept = ['2026-08-28', '2026-09-28'];
    const schedule = payday({ scheduleChange: { on: '2026-10-05', lastPayday: '2026-09-28' } });
    expect(starts('2026-09-01', '2027-01-01', { kept, schedule })).toEqual([
      '2026-08-28',
      '2026-09-28',
      '2026-10-30',
      '2026-11-30',
      '2026-12-31'
    ]);
  });

  it('takes the schedule from before a change only up to its last payday', () => {
    const changed = payday({ scheduleChange: { on: '2026-12-10', lastPayday: '2026-11-28' } });
    // 30 Oct is from the schedule now. 30 Nov never came.
    expect(starts('2026-11-05', '2027-01-01', { schedule: changed })).toEqual([
      '2026-10-30',
      '2026-11-28',
      '2026-12-31'
    ]);
  });

  it('leaves out a payday worked out just before one that is known', () => {
    const changed = payday({ scheduleChange: { on: '2026-12-10', lastPayday: '2026-12-02' } });
    expect(starts('2026-11-05', '2026-12-20', { schedule: changed })).toEqual([
      '2026-10-30',
      '2026-12-02'
    ]);
  });
});
