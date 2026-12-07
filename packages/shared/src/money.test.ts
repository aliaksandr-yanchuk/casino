import { describe, expect, it } from 'vitest';
import { add, fromDb, money, subtract } from './money.ts';

describe('Money', () => {
  it('adds and subtracts in minor units', () => {
    expect(add(money(150, 'EUR'), money(50, 'EUR'))).toEqual({ amount: 200, currency: 'EUR' });
    expect(subtract(money(150, 'EUR'), money(50, 'EUR'))).toEqual({ amount: 100, currency: 'EUR' });
  });

  it('rejects floats, negatives and bad currencies', () => {
    expect(() => money(1.5, 'EUR')).toThrow();
    expect(() => money(-1, 'EUR')).toThrow();
    expect(() => money(1, 'eur')).toThrow();
  });

  it('rejects mixing currencies', () => {
    expect(() => add(money(1, 'EUR'), money(1, 'USD'))).toThrow(/mismatch/);
  });

  it('refuses to go negative', () => {
    expect(() => subtract(money(50, 'EUR'), money(100, 'EUR'))).toThrow();
  });

  it('parses BIGINT strings from Postgres', () => {
    expect(fromDb('1000', 'EUR')).toEqual({ amount: 1000, currency: 'EUR' });
    expect(() => fromDb('9007199254740993', 'EUR')).toThrow(/safe integer/);
  });
});
