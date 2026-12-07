import { z } from 'zod';

// Amounts are integers in minor units (cents). Never floats.
export const MinorUnits = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const Currency = z.string().regex(/^[A-Z]{3}$/, 'ISO 4217 code, e.g. EUR');
export const Money = z.object({ amount: MinorUnits, currency: Currency });
export type Money = z.infer<typeof Money>;

export function money(amount: number, currency: string): Money {
  return Money.parse({ amount, currency });
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new Error(`Currency mismatch: ${a.currency} vs ${b.currency}`);
  }
}

export function add(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return money(a.amount + b.amount, a.currency);
}

// Throws if the result would be negative: a balance can never go below zero.
export function subtract(a: Money, b: Money): Money {
  sameCurrency(a, b);
  return money(a.amount - b.amount, a.currency);
}

// Postgres returns BIGINT as a string; convert it without losing precision silently.
export function fromDb(value: string, currency: string): Money {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`Not a safe integer amount: ${value}`);
  return money(n, currency);
}
