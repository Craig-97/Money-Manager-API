import type { Budget } from '../../models/budget/Budget';
import type { Payday, PaydayScheduleChange } from '../../models/payday/Payday';
import { addDays, toIsoDay, ukDay } from '../dates';
import { bankHolidaysFor } from './bankHolidays';
import { paydaysBetween } from './paydays';

// Further back than the last payday can be when pay comes once a year
const LOOK_BACK_DAYS = 400;

/*
 * What to keep of the old schedule when it's replaced today: its latest payday, which the current
 * cycle carries on from. A payday today counts only once its cycle is started; until then it's the
 * next payday, which the new schedule decides. Call this before the payday is changed.
 */
export const changeScheduleToday = async (
  payday: Payday,
  { cycleStartedOn }: Pick<Budget, 'cycleStartedOn'>
): Promise<PaydayScheduleChange> => {
  const today = ukDay();
  const on = toIsoDay(today);
  const started = cycleStartedOn && toIsoDay(cycleStartedOn);
  const holidays = await bankHolidaysFor(payday.bankHolidayRegion);

  // Without the bank holidays, the last payday could come out days late and look like a new one
  if (started && payday.bankHolidayRegion && !holidays.size) return { on, lastPayday: started };

  const paydays = paydaysBetween(payday, holidays, {
    from: addDays(today, -LOOK_BACK_DAYS),
    to: started === on ? today : addDays(today, -1)
  });
  return { on, lastPayday: paydays.at(-1) ?? started ?? on };
};
