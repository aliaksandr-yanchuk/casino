import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApp as buildWallet } from '@casino/wallet/app';
import { config as walletConfig } from '@casino/wallet/config';
import { noFaults, type Faults } from '@casino/wallet/faults';
import { buildApp } from './app.ts';

const pool = new pg.Pool({ connectionString: walletConfig.DATABASE_URL });
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
afterAll(() => pool.end());

const GAME_TIMEOUT_MS = 200;

// A real wallet on a random port with the given faults, and a game server that calls it over HTTP.
async function start(faults: Partial<Faults> = {}) {
  const wallet = buildWallet(pool, 'silent', { ...noFaults, ...faults });
  // Every answer the wallet produced, including ones the game never received.
  const responses: Array<{ url: string; status: number; body: string }> = [];
  wallet.addHook('onSend', async (req, reply, payload) => {
    responses.push({ url: req.routeOptions.url ?? '', status: reply.statusCode, body: String(payload) });
    return payload;
  });
  const url = await wallet.listen({ port: 0, host: '127.0.0.1' });
  const game = buildApp('silent', { url, timeoutMs: GAME_TIMEOUT_MS, retryBaseMs: 5 });
  cleanups.push(() => wallet.close(), () => game.close());

  const playerId = `player-${randomUUID()}`;
  const dep = await wallet.inject({
    method: 'POST',
    url: `/players/${playerId}/deposit`,
    payload: { transactionId: randomUUID(), amount: 1000, currency: 'EUR' },
  });
  expect(dep.statusCode).toBe(200);

  const play = async (bet = 100) => {
    const res = await game.inject({
      method: 'POST',
      url: '/rounds',
      payload: { playerId, bet: { amount: bet, currency: 'EUR' } },
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  return { playerId, play, responses };
}

// Scripted "random" for the wallet's faults: returns `values` in order, then `then` forever.
// With a rate of 0.5, a value of 0 makes that fault fire and 0.99 makes it pass.
function script(values: number[], then = 0.99) {
  const queue = [...values];
  return Object.assign(() => queue.shift() ?? then, { allUsed: () => queue.length === 0 });
}

async function entriesOfRound(roundId: string) {
  const { rows } = await pool.query<{ type: string; amount: string }>(
    'SELECT type, amount FROM ledger_entries WHERE round_id = $1 ORDER BY id',
    [roundId],
  );
  return rows.map((r) => `${r.type} ${r.amount}`);
}

async function balanceOf(playerId: string) {
  const { rows } = await pool.query<{ balance: string; sum: string }>(
    `SELECT a.balance, (SELECT COALESCE(SUM(amount), 0)::bigint FROM ledger_entries e WHERE e.player_id = a.player_id) AS sum
       FROM accounts a WHERE a.player_id = $1`,
    [playerId],
  );
  expect(rows[0]!.balance).toBe(rows[0]!.sum); // cached balance = sum of the ledger
  return Number(rows[0]!.balance);
}

describe('game rounds', () => {
  it('completes a round: one debit, one credit', async () => {
    const { playerId, play } = await start();
    const round = await play(100);

    expect(round.status).toBe('completed');
    expect(round.balance.amount).toBe(1000 - 100 + round.win.amount);
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', `credit ${round.win.amount}`]);
    expect(await balanceOf(playerId)).toBe(round.balance.amount);
  });

  it('lost response on the debit: the retry is replayed, the player is debited once', async () => {
    const random = script([0]); // the first debit commits, then its response is dropped
    const { playerId, play } = await start({ lostResponseRate: 0.5, random });
    const round = await play(100);

    expect(random.allUsed()).toBe(true);
    expect(round.status).toBe('completed');
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', `credit ${round.win.amount}`]);
    expect(await balanceOf(playerId)).toBe(900 + round.win.amount);
  });

  it('lost response on every debit attempt: the rollback refunds the debit', async () => {
    const random = script([0, 0, 0, 0]);
    const { playerId, play } = await start({ lostResponseRate: 0.5, random });
    const round = await play(100);

    expect(random.allUsed()).toBe(true);
    expect(round.status).toBe('rolled_back');
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', 'rollback 100']);
    expect(await balanceOf(playerId)).toBe(1000);
  });

  it('500 on every debit attempt: the rollback records a marker, nothing moves', async () => {
    const random = script([0, 0, 0, 0]);
    const { playerId, play } = await start({ errorRate: 0.5, random });
    const round = await play(100);

    expect(random.allUsed()).toBe(true);
    expect(round.status).toBe('rolled_back');
    expect(await entriesOfRound(round.roundId)).toEqual(['rollback 0']);
    expect(await balanceOf(playerId)).toBe(1000);
  });

  it('timeout: the slow first attempt is still processed, as a replay of the retry', async () => {
    // First debit waits 2× the game's timeout and is processed anyway; everything after is fast.
    const random = script([1], 0);
    const { playerId, play, responses } = await start({ delayMs: GAME_TIMEOUT_MS * 2, random });
    const round = await play(100);

    expect(round.status).toBe('completed');
    await new Promise((r) => setTimeout(r, GAME_TIMEOUT_MS * 2)); // let the slow attempt finish
    const debits = responses.filter((r) => r.url === '/debit');
    expect(debits.map((r) => r.status)).toEqual([200, 200]); // the retry, then the late first attempt
    expect(debits[0]!.body).toBe(debits[1]!.body); // ...which got the replayed response
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', `credit ${round.win.amount}`]);
    expect(await balanceOf(playerId)).toBe(900 + round.win.amount);
  });

  it('slow debit arrives after its rollback: rejected, no money moves (rule 5 with real timing)', async () => {
    // Attempt 1: no 500, delayed past the timeout. Attempts 2-4: 500. Rollback: fast.
    const random = script([0.99, 1, 0, 0, 0, 0.99, 0]);
    const { playerId, play, responses } = await start({ errorRate: 0.5, delayMs: GAME_TIMEOUT_MS * 2, random });
    const round = await play(100);

    expect(round.status).toBe('rolled_back');
    await new Promise((r) => setTimeout(r, GAME_TIMEOUT_MS * 2)); // let the slow attempt finish
    expect(random.allUsed()).toBe(true);
    const late = responses.find((r) => r.url === '/debit' && r.status === 409);
    expect(JSON.parse(late!.body).error.code).toBe('TRANSACTION_ROLLED_BACK');
    expect(await entriesOfRound(round.roundId)).toEqual(['rollback 0']);
    expect(await balanceOf(playerId)).toBe(1000);
  });

  it('lost response on the credit: retried with the same transactionId, credited once', async () => {
    const random = script([0.99, 0]); // debit answers normally, the credit's response is dropped
    const { playerId, play } = await start({ lostResponseRate: 0.5, random });
    const round = await play(100);

    expect(random.allUsed()).toBe(true);
    expect(round.status).toBe('completed');
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', `credit ${round.win.amount}`]);
    expect(await balanceOf(playerId)).toBe(900 + round.win.amount);
  });

  it('insufficient funds: rejected, and a rollback marker blocks any late copy of the debit', async () => {
    const { playerId, play } = await start();
    const round = await play(5000);

    expect(round.status).toBe('rejected');
    expect(round.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await entriesOfRound(round.roundId)).toEqual(['rollback 0']);
    expect(await balanceOf(playerId)).toBe(1000);
  });

  it('30 concurrent rounds with every fault on: the ledger stays exact', { timeout: 30_000 }, async () => {
    const { playerId, play } = await start({
      errorRate: 0.2,
      lostResponseRate: 0.2,
      delayMs: GAME_TIMEOUT_MS * 1.5, // about a third of calls time out
    });
    const rounds = await Promise.all(Array.from({ length: 30 }, () => play(10)));

    let expected = 1000;
    for (const round of rounds) {
      const entries = await entriesOfRound(round.roundId);
      if (round.status === 'completed') {
        expect(entries).toEqual(['debit -10', `credit ${round.win.amount}`]);
        expected += round.win.amount - 10;
      } else {
        expect(round.status).toBe('rolled_back');
        // Either the debit landed and was refunded, or only the marker exists.
        expect([['debit -10', 'rollback 10'], ['rollback 0']]).toContainEqual(entries);
      }
    }
    // Let slow copies finish: a late copy of a rolled-back debit must not move money.
    await new Promise((r) => setTimeout(r, GAME_TIMEOUT_MS * 2));
    expect(await balanceOf(playerId)).toBe(expected);
  });
});
