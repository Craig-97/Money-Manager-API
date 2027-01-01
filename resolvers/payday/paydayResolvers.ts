import type { Request } from 'express';
import { checkAuth } from '../../middleware/isAuth';
import { Budget } from '../../models/budget/Budget';
import { Payday } from '../../models/payday/Payday';
import type { PaydayInput } from '../../types/payday/paydayTypes';
import {
  PAYDAY_NOT_FOUND,
  PAYDAY_OVERRIDE_INVALID,
  ownDocumentOrThrow,
  parseInput,
  paydayInput,
  paydayOverride,
  addDays,
  toIsoDay
} from '../../utils';
import { changeScheduleToday } from '../../utils/payday';

// Changes the schedule from the next payday. The current cycle keeps its start: applied to the past,
// a new schedule could give a payday that never came, and ask for a cycle to be started for it.
const updatePayday = async (
  _: unknown,
  { id, input }: { id: string; input: PaydayInput },
  req: Request
) => {
  checkAuth(req);
  const currentPayday = await ownDocumentOrThrow(Payday, { id, req, notFound: PAYDAY_NOT_FOUND });
  input = parseInput(paydayInput, input);

  const budget = await Budget.findById(currentPayday.budget).select({ cycleStartedOn: 1 });
  const scheduleChange = await changeScheduleToday(currentPayday, budget ?? {});

  Object.assign(currentPayday, input, { scheduleChange }).increment();
  await currentPayday.save();

  return { payday: currentPayday, success: true };
};

// Moves one payday to another date, or back to the usual date when `date` is left out. An override
// belongs to the date the rule gave, so it stops mattering once that date has passed, unless the
// current cycle started on it: without it, the payday would seem to come again on its usual date.
const setPaydayOverride = async (
  _: unknown,
  { id, for: usual, date }: { id: string; for: string; date?: string | null },
  req: Request
) => {
  checkAuth(req);
  const payday = await ownDocumentOrThrow(Payday, { id, req, notFound: PAYDAY_NOT_FOUND });

  parseInput(paydayOverride, { for: usual, date }, issue => PAYDAY_OVERRIDE_INVALID(issue.message));

  // A day's grace so someone just behind UTC doesn't lose an override still in force for them
  const cutoff = toIsoDay(addDays(new Date(), -1));
  const budget = await Budget.findById(payday.budget).select({ cycleStartedOn: 1 });
  const started = budget?.cycleStartedOn && toIsoDay(budget.cycleStartedOn);
  const kept = payday.overrides.filter(
    item => item.for !== usual && (item.for >= cutoff || item.date === started)
  );
  const overrides = date && date !== usual ? [...kept, { for: usual, date }] : kept;
  overrides.sort((a, b) => a.for.localeCompare(b.for));

  payday.set('overrides', overrides);
  payday.increment();
  await payday.save();

  return { payday, success: true };
};

export const paydayResolvers = {
  Mutation: {
    updatePayday,
    setPaydayOverride
  }
};
