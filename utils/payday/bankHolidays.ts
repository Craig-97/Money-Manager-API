import type { BankHolidayRegion } from '../../constants/payday';
import { logger } from '../logger';
import type { BankHolidays } from './paydays';

// Where gov.uk lists the UK's bank holidays. BANK_HOLIDAYS_URL can point elsewhere, or be set
// empty to go without them, as the tests do.
const DEFAULT_URL = 'https://www.gov.uk/bank-holidays.json';

const REGION_KEYS: Record<BankHolidayRegion, string> = {
  ENGLAND_AND_WALES: 'england-and-wales',
  SCOTLAND: 'scotland',
  NORTHERN_IRELAND: 'northern-ireland'
};

type AllRegions = Partial<Record<string, { events: { date: string }[] }>>;

// The list changes a few times a year, so a fetched copy is good for half a day
const CACHE_MS = 12 * 60 * 60 * 1000;

const NO_HOLIDAYS: BankHolidays = new Set();

// gov.uk is someone else's service: give up on it after this long
export const FETCH_TIMEOUT_MS = 3000;
// After a failure, carry on without asking again for this long
export const RETRY_AFTER_MS = 60 * 1000;

const fetchAll = async (): Promise<AllRegions> => {
  const url = process.env.BANK_HOLIDAYS_URL ?? DEFAULT_URL;
  if (!url) return {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`Bank holidays request failed: ${response.status}`);
    return (await response.json()) as AllRegions;
  } finally {
    clearTimeout(timer);
  }
};

const forRegion = (data: AllRegions, region: BankHolidayRegion): BankHolidays =>
  new Set((data[REGION_KEYS[region]]?.events ?? []).map(event => event.date));

/* A region's bank holidays, straight from gov.uk; throws when it can't be reached */
export const fetchBankHolidays = async (region: BankHolidayRegion) =>
  forRegion(await fetchAll(), region);

let cached: { data: AllRegions; at: number } | null = null;
let failedAt: number | null = null;
let inFlight: Promise<void> | null = null;

/* Forgets what's kept, for tests */
export const resetBankHolidays = () => {
  cached = null;
  failedAt = null;
  inFlight = null;
};

// One request at a time, however many callers are waiting on it
const refresh = () => {
  inFlight ??= fetchAll()
    .then(data => {
      cached = { data, at: Date.now() };
      failedAt = null;
    })
    .catch((error: unknown) => {
      failedAt = Date.now();
      logger.warn({ err: error }, 'Could not load bank holidays');
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
};

/*
 * A region's bank holidays, kept for half a day. When gov.uk can't be reached (or takes over 3
 * seconds) it carries on with the last list it had, or without any: a payday a day out is better
 * than no calendar at all. After a failure it doesn't ask again for a minute. Call this before
 * opening a transaction, not inside one.
 */
export const bankHolidaysFor = async (region: BankHolidayRegion | null | undefined) => {
  if (!region) return NO_HOLIDAYS;
  const now = Date.now();
  const stale = !cached || now - cached.at > CACHE_MS;
  const coolingOff = failedAt !== null && now - failedAt < RETRY_AFTER_MS;
  if (stale && !coolingOff) await refresh();
  return cached ? forRegion(cached.data, region) : NO_HOLIDAYS;
};
