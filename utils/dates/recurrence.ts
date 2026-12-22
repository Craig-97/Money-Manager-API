import type { PaymentFrequency } from '../../constants/payment';

export const DAY_MS = 24 * 60 * 60 * 1000;

// Months between occurrences for the month-based frequencies
const MONTH_STEPS: Partial<Record<PaymentFrequency, number>> = {
  MONTHLY: 1,
  QUARTERLY: 3,
  BIANNUALLY: 6,
  ANNUALLY: 12
};

// Days between occurrences for the week-based frequencies
const DAY_STEPS: Partial<Record<PaymentFrequency, number>> = {
  WEEKLY: 7,
  BIWEEKLY: 14
};

// Enough occurrences to cover a weekly payment for well over a century
const MAX_OCCURRENCES = 10_000;

export interface Schedule {
  firstPaymentDate: Date;
  frequency: PaymentFrequency;
  lastPaymentDate?: Date | null;
}

// Made once, as making one is most of the work of formatting a date
const UK_DATE = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London' });

/* Midnight UTC on the given day in the UK, which is how dates sent as YYYY-MM-DD are stored */
export const ukDay = (date: Date = new Date()) => {
  const [day, month, year] = UK_DATE.format(date).split('/').map(Number);
  return new Date(Date.UTC(year, month - 1, day));
};

export const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

/* A day as 'YYYY-MM-DD', and back to midnight UTC on it */
export const toIsoDay = (date: Date) => date.toISOString().slice(0, 10);
export const fromIsoDay = (value: string) => new Date(`${value}T00:00:00Z`);

/* The given day in a month, or the month's last day when it's shorter: the 31st falls on 28 Feb */
export const dayInMonth = ({ year, month, day }: { year: number; month: number; day: number }) => {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay)));
};

/* Whole days from one day to another, negative when it's earlier */
export const daysBetween = (from: Date, to: Date) =>
  Math.round((to.getTime() - from.getTime()) / DAY_MS);

/*
 * The kth date a payment falls on, counting the first as 0. Month-based payments keep the first
 * date's day, moving to the end of shorter months: the 31st falls on 28 Feb, then 31 Mar.
 */
export const occurrence = (first: Date, frequency: PaymentFrequency, k: number) => {
  const days = DAY_STEPS[frequency];
  if (days) return addDays(first, days * k);

  const months = (MONTH_STEPS[frequency] ?? 1) * k;
  return dayInMonth({
    year: first.getUTCFullYear(),
    month: first.getUTCMonth() + months,
    day: first.getUTCDate()
  });
};

/*
 * Which occurrence, counting the first as 0, is the first on or after `from`, or MAX_OCCURRENCES
 * when there isn't one that close. The count is worked out from the gap rather than by stepping
 * through every date since the first, then nudged: a month-based date moved to the end of a shorter
 * month, or a time of day, can put the estimate one out either way.
 */
const firstOnOrAfter = (first: Date, frequency: PaymentFrequency, from: Date) => {
  const days = DAY_STEPS[frequency];
  const estimate = days
    ? Math.floor(daysBetween(first, from) / days)
    : Math.floor(
        ((from.getUTCFullYear() - first.getUTCFullYear()) * 12 +
          from.getUTCMonth() -
          first.getUTCMonth()) /
          (MONTH_STEPS[frequency] ?? 1)
      );
  // An invalid `from` is never reached, as no date is on or after it
  if (!Number.isFinite(estimate)) return MAX_OCCURRENCES;

  let k = Math.min(Math.max(estimate, 0), MAX_OCCURRENCES);
  while (k > 0 && occurrence(first, frequency, k - 1) >= from) k--;
  while (k < MAX_OCCURRENCES && occurrence(first, frequency, k) < from) k++;
  return k;
};

/* The first date the payment falls on that is on or after `from`, or null once it has ended */
export const nextOccurrence = (
  { firstPaymentDate, frequency, lastPaymentDate }: Schedule,
  from: Date
) => {
  const k = firstOnOrAfter(firstPaymentDate, frequency, from);
  if (k >= MAX_OCCURRENCES) return null;
  const date = occurrence(firstPaymentDate, frequency, k);
  return lastPaymentDate && date > lastPaymentDate ? null : date;
};

/* The date the payment fell on before `date`, or null when `date` is its first */
export const previousOccurrence = ({ firstPaymentDate, frequency }: Schedule, date: Date) => {
  const k = firstOnOrAfter(firstPaymentDate, frequency, date);
  return k > 0 ? occurrence(firstPaymentDate, frequency, k - 1) : null;
};

/* Every date the payment falls on from `from` up to, but not including, `until` */
export const occurrencesBefore = (
  { firstPaymentDate, frequency, lastPaymentDate }: Schedule,
  from: Date,
  until: Date
) => {
  const dates: Date[] = [];
  for (let k = firstOnOrAfter(firstPaymentDate, frequency, from); k < MAX_OCCURRENCES; k++) {
    const date = occurrence(firstPaymentDate, frequency, k);
    if ((lastPaymentDate && date > lastPaymentDate) || !(date < until)) break;
    dates.push(date);
  }
  return dates;
};
