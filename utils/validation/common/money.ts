import { z } from 'zod';

const MAX_MONEY = 1_000_000_000;

// Whole pence: 1.01 and -1.5 are fine, 1.005 and 0.001 would be rounded and lose money. Rounding to
// two places and comparing is exact for any amount that was written with two places or fewer.
const isWholePence = (value: number) => Number(value.toFixed(2)) === value;

// A balance or income: can be negative (an overdraft), but has to be a real, sensible number in
// pounds and pence
export const money = z
  .number()
  .finite()
  .refine(isWholePence, 'Amounts can have at most 2 decimal places (pence)')
  .min(-MAX_MONEY, 'Amounts must be under a billion')
  .max(MAX_MONEY, 'Amounts must be under a billion');

// What a payment costs or brings in
export const amount = money.min(0, "Amounts can't be negative");
