import type { Payday } from '../../models/payday/Payday';
import { addDays, daysBetween, fromIsoDay, toIsoDay } from '../dates';
import { MAX_MOVE_DAYS } from './nonWorkingDays';
import { DEFAULT_PAYDAY, paydaysBetween, type BankHolidays } from './paydays';

// The most cycles that are kept and shown: three years of monthly pay
export const MAX_PAY_CYCLES = 36;

// Further back than the last payday can be when pay comes once a year
export const LOOK_BACK_DAYS = 400;

interface CycleStarts {
  // The paydays already started, which never move however the schedule changes
  kept: readonly Date[];
  // None: the schedule the app assumes
  payday: Payday | null | undefined;
  holidays: BankHolidays;
  from: Date;
  to: Date;
}

/*
 * Paydays before the earliest one that's known for sure, worked out from the schedule as it is now.
 * One that falls just before the known one is the same payday on another schedule, so it's left out.
 */
const startsBefore = (known: string | undefined, { payday, holidays, from, to }: CycleStarts) => {
  const rule = { ...DEFAULT_PAYDAY, ...payday, scheduleChange: undefined };
  const until = known ? addDays(fromIsoDay(known), -1) : to;
  const starts = paydaysBetween(rule, holidays, {
    from: addDays(from, -LOOK_BACK_DAYS),
    to: until
  });
  const last = starts.at(-1);
  const previous = starts.at(-2);
  if (!known || !last || !previous) return starts;
  const usual = daysBetween(fromIsoDay(previous), fromIsoDay(last));
  const gap = daysBetween(fromIsoDay(last), fromIsoDay(known));
  return gap * 2 < usual ? starts.slice(0, -1) : starts;
};

/*
 * Paydays since the last one that's known. One worked out just after it is the same payday on the
 * day it would have been, such as when it was moved for a bank holiday and the holidays can't be
 * loaded now, so it's left out. After a change of schedule the next payday really can be that close.
 */
const startsAfter = (known: string, { payday, holidays, to }: CycleStarts) => {
  const rule = payday ?? DEFAULT_PAYDAY;
  const last = fromIsoDay(known);
  const paydays = paydaysBetween(rule, holidays, { from: addDays(last, -LOOK_BACK_DAYS), to });
  const since = paydays.filter(day => day > known);
  const next = since[0];
  const previous = paydays[paydays.indexOf(next) - 1];
  if (!next || !previous || rule.scheduleChange?.lastPayday === known) return since;
  const usual = daysBetween(fromIsoDay(previous), fromIsoDay(next));
  const gap = daysBetween(last, fromIsoDay(next));
  const same = gap <= MAX_MOVE_DAYS && gap * 2 < usual && previous < known;
  return same ? since.slice(1) : since;
};

/*
 * The day each pay cycle started, oldest first, from the cycle `from` falls in to the one `to`
 * does. Paydays that were started are kept as they were; any since, and any before the first one
 * kept, come from the payday schedule.
 */
export const payCycleStarts = (input: CycleStarts) => {
  const { kept, payday, from, to } = input;
  const lastBeforeChange = payday?.scheduleChange?.lastPayday;
  const known = kept.length
    ? kept.map(toIsoDay).sort()
    : lastBeforeChange && lastBeforeChange <= toIsoDay(to)
      ? [lastBeforeChange]
      : [];
  const last = known.at(-1);
  const starts = [
    ...startsBefore(known[0], input),
    ...known,
    ...(last ? startsAfter(last, input) : [])
  ];
  const first = starts.findLastIndex(start => start <= toIsoDay(from));
  return starts.slice(Math.max(first, 0)).map(fromIsoDay);
};
