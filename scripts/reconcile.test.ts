import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { config } from '../services/wallet/src/config.ts';
import { credit, debit, deposit } from '../services/wallet/src/ledger.ts';
import { reconcile } from './reconcile.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
afterAll(() => pool.end());

it('reports nothing for a clean ledger, then an open round and a wrong cached balance', async () => {
  const playerId = `reconcile-${randomUUID()}`;
  const money = (amount: number, roundId: string) => ({
    transactionId: randomUUID(), roundId, playerId, amount, currency: 'EUR',
  });
  await deposit(pool, playerId, { transactionId: randomUUID(), amount: 1000, currency: 'EUR' });
  await debit(pool, money(100, 'closed'));
  await credit(pool, money(200, 'closed'));
  expect(await reconcile(pool, playerId)).toEqual([]);

  await debit(pool, money(100, 'open'));
  await pool.query('UPDATE accounts SET balance = balance + 1 WHERE player_id = $1', [playerId]);
  try {
    expect(await reconcile(pool, playerId)).toEqual([
      `(a) player ${playerId}: cached balance 1001, ledger sum 1000`,
      `(c) round open of ${playerId} did not end exactly once: debit`,
    ]);
  } finally {
    // Leave the shared database clean for a full `pnpm reconcile`.
    await pool.query('UPDATE accounts SET balance = balance - 1 WHERE player_id = $1', [playerId]);
    await credit(pool, money(0, 'open'));
  }
});
