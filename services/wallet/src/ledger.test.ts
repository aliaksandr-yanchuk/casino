import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { config } from './config.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const app = buildApp(pool, 'silent');

afterAll(async () => {
  await app.close();
  await pool.end();
});

// Every test uses fresh IDs, so tests never see each other's data and need no cleanup.
const newId = (prefix: string) => `${prefix}-${randomUUID()}`;

const post = (url: string, payload: object) => app.inject({ method: 'POST', url, payload });

async function newFundedPlayer(amount: number): Promise<string> {
  const playerId = newId('player');
  const res = await post(`/players/${playerId}/deposit`, {
    transactionId: newId('dep'),
    amount,
    currency: 'EUR',
  });
  expect(res.statusCode).toBe(200);
  return playerId;
}

function debitBody(playerId: string, amount: number, transactionId = newId('tx')) {
  return { transactionId, roundId: newId('round'), playerId, amount, currency: 'EUR' };
}

// The core ledger invariant: cached balance = sum of entries. Returns state for assertions.
async function ledgerState(playerId: string) {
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

describe('deposit and balance', () => {
  it('deposits create the account and add to the balance', async () => {
    const playerId = await newFundedPlayer(1000);
    await post(`/players/${playerId}/deposit`, { transactionId: newId('dep'), amount: 500, currency: 'EUR' });

    const res = await app.inject({ method: 'GET', url: `/players/${playerId}/balance` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ playerId, balance: { amount: 1500, currency: 'EUR' } });
    expect(await ledgerState(playerId)).toEqual({ balance: 1500, entries: 2 });
  });

  it('rejects a deposit in a different currency', async () => {
    const playerId = await newFundedPlayer(1000);
    const res = await post(`/players/${playerId}/deposit`, {
      transactionId: newId('dep'),
      amount: 500,
      currency: 'USD',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('CURRENCY_MISMATCH');
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 1 });
  });

  it('returns 404 for an unknown player', async () => {
    const res = await app.inject({ method: 'GET', url: `/players/${newId('nobody')}/balance` });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('PLAYER_NOT_FOUND');
  });
});

describe('debit and credit', () => {
  it('debit and credit move money and return the balance after', async () => {
    const playerId = await newFundedPlayer(1000);
    const d = await post('/debit', debitBody(playerId, 100));
    expect(d.statusCode).toBe(200);
    expect(d.json().balance).toEqual({ amount: 900, currency: 'EUR' });

    const c = await post('/credit', debitBody(playerId, 250));
    expect(c.json().balance).toEqual({ amount: 1150, currency: 'EUR' });

    const zero = await post('/credit', debitBody(playerId, 0)); // lost round
    expect(zero.statusCode).toBe(200);
    expect(await ledgerState(playerId)).toEqual({ balance: 1150, entries: 4 });
  });

  it('rejects invalid amounts', async () => {
    const playerId = await newFundedPlayer(1000);
    for (const amount of [1.5, -100, 0]) {
      const res = await post('/debit', debitBody(playerId, amount));
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('returns 404 when debiting an unknown player', async () => {
    const res = await post('/debit', debitBody(newId('nobody'), 100));
    expect(res.statusCode).toBe(404);
  });
});

describe('rule 1: same transactionId + same body → original response, no new entry', () => {
  it('replays the original response, even after the balance has changed', async () => {
    const playerId = await newFundedPlayer(1000);
    const body = debitBody(playerId, 100);

    const first = await post('/debit', body);
    await post('/credit', debitBody(playerId, 50)); // balance moves on to 950
    const retry = await post('/debit', body);

    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual(first.json());
    expect(retry.json().balance.amount).toBe(900); // the balance right after the debit, not 950
    expect(await ledgerState(playerId)).toEqual({ balance: 950, entries: 3 });
  });

  it('debits once when 10 copies of the same request arrive at the same time', async () => {
    const playerId = await newFundedPlayer(1000);
    const body = debitBody(playerId, 100);

    const results = await Promise.all(Array.from({ length: 10 }, () => post('/debit', body)));

    expect(results.map((r) => r.statusCode)).toEqual(Array(10).fill(200));
    expect(new Set(results.map((r) => r.body)).size).toBe(1);
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
  });
});

describe('rule 2: same transactionId + different body → 409', () => {
  it('rejects a different amount, a different endpoint and a different player', async () => {
    const playerId = await newFundedPlayer(1000);
    const otherPlayer = await newFundedPlayer(1000);
    const body = debitBody(playerId, 100);
    await post('/debit', body);

    for (const [url, changed] of [
      ['/debit', { ...body, amount: 200 }],
      ['/debit', { ...body, roundId: newId('round') }],
      ['/credit', body],
      ['/debit', { ...body, playerId: otherPlayer }],
    ] as const) {
      const res = await post(url, changed);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    }
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
    expect(await ledgerState(otherPlayer)).toEqual({ balance: 1000, entries: 1 });
  });

  it('lets only one of two players win when both use the same transactionId at once', async () => {
    const a = await newFundedPlayer(1000);
    const b = await newFundedPlayer(1000);

    // Different players lock different rows, so this race is settled by the UNIQUE constraint.
    for (let i = 0; i < 20; i++) {
      const transactionId = newId('tx');
      const results = await Promise.all([
        post('/debit', debitBody(a, 10, transactionId)),
        post('/debit', debitBody(b, 10, transactionId)),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    }
    const [sa, sb] = [await ledgerState(a), await ledgerState(b)];
    expect(sa.entries + sb.entries).toBe(2 + 20);
  });
});

describe('rule 3: insufficient funds → clear error, no entry', () => {
  it('rejects a debit larger than the balance', async () => {
    const playerId = await newFundedPlayer(1000);
    const res = await post('/debit', debitBody(playerId, 1001));

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 1 });
  });
});

describe('concurrency', () => {
  it('balance 1000, 50 parallel debits of 100 → exactly 10 succeed, never negative', async () => {
    const playerId = await newFundedPlayer(1000);

    const results = await Promise.all(
      Array.from({ length: 50 }, () => post('/debit', debitBody(playerId, 100))),
    );

    const ok = results.filter((r) => r.statusCode === 200);
    const rejected = results.filter((r) => r.json().error?.code === 'INSUFFICIENT_FUNDS');
    expect(ok).toHaveLength(10);
    expect(rejected).toHaveLength(40);
    // Each success saw a distinct balance: 900, 800, ..., 0.
    expect(ok.map((r) => r.json().balance.amount).sort((x, y) => x - y)).toEqual(
      [0, 100, 200, 300, 400, 500, 600, 700, 800, 900],
    );
    expect(await ledgerState(playerId)).toEqual({ balance: 0, entries: 11 });
  });
});

describe('ledger is append-only', () => {
  it('refuses UPDATE and DELETE on ledger entries', async () => {
    const playerId = await newFundedPlayer(1000);
    await expect(
      pool.query('UPDATE ledger_entries SET amount = 1 WHERE player_id = $1', [playerId]),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM ledger_entries WHERE player_id = $1', [playerId])).rejects.toThrow(
      /append-only/,
    );
  });
});
