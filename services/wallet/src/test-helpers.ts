import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect } from 'vitest';
import { buildApp } from './app.ts';
import { config } from './config.ts';

// One pool + app per test file (Vitest loads this module separately for each file).
// Each file calls afterAll(closeTestApp).
export const pool = new pg.Pool({ connectionString: config.DATABASE_URL }); // the owner, for the tests themselves
export const walletPool = new pg.Pool({ connectionString: process.env.WALLET_DATABASE_URL });
export const app = buildApp(walletPool, 'silent');

export async function closeTestApp() {
  await app.close();
  await walletPool.end();
  await pool.end();
}

// Every test uses fresh IDs, so tests never see each other's data and need no cleanup.
export const newId = (prefix: string) => `${prefix}-${randomUUID()}`;

export const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });

export async function newFundedPlayer(amount: number): Promise<string> {
  const playerId = newId('player');
  const res = await post(`/players/${playerId}/deposit`, {
    transactionId: newId('dep'),
    amount,
    currency: 'EUR',
  });
  expect(res.statusCode).toBe(200);
  return playerId;
}

// Body for /debit or /credit.
export function moneyBody(playerId: string, amount: number, roundId = newId('round'), transactionId = newId('tx')) {
  return { transactionId, roundId, playerId, amount, currency: 'EUR' };
}

export function rollbackBody(playerId: string, roundId: string, originalTransactionId: string) {
  return { transactionId: newId('rb'), originalTransactionId, roundId, playerId };
}

// The core ledger invariant: cached balance = sum of entries. Returns state for assertions.
export async function ledgerState(playerId: string) {
  const { rows } = await pool.query<{ balance: string; sum: string; entries: string }>(
    `SELECT a.balance, COALESCE(SUM(e.amount), 0)::bigint AS sum, COUNT(e.id) AS entries
       FROM accounts a LEFT JOIN ledger_entries e USING (player_id)
      WHERE a.player_id = $1
      GROUP BY a.balance`,
    [playerId],
  );
  const row = rows[0]!;
  expect(row.balance).toBe(row.sum);
  return { balance: Number(row.balance), entries: Number(row.entries) };
}

export function expectError(res: { statusCode: number; json: () => any }, status: number, code: string) {
  expect({ status: res.statusCode, code: res.json().error?.code }).toEqual({ status, code });
}
