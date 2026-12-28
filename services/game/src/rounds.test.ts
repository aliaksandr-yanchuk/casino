import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp as buildWallet } from '@casino/wallet/app';
import { noFaults, type Faults } from '@casino/wallet/faults';
import { buildApp } from './app.ts';
import { recoverRounds, reportOpenRounds } from './recovery.ts';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL }); // the owner, for the tests themselves
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
afterAll(() => pool.end());

const GAME_TIMEOUT_MS = 200;

// A real wallet on a random port with the given faults, and a game server that calls it over HTTP.
// `beforeAnswer` runs once per path, after the wallet has committed but before the game gets the answer.
async function start(faults: Partial<Faults> = {}, beforeAnswer: Record<string, () => Promise<void>> = {}) {
  const walletPool = new pg.Pool({ connectionString: process.env.WALLET_DATABASE_URL });
  const gamePool = new pg.Pool({ connectionString: process.env.GAME_DATABASE_URL });
  const wallet = buildWallet(walletPool, 'silent', { ...noFaults, ...faults });
  // Every answer the wallet produced, including ones the game never received.
  const responses: Array<{ url: string; status: number; body: string }> = [];
  wallet.addHook('onSend', async (req, reply, payload) => {
    responses.push({ url: req.routeOptions.url ?? '', status: reply.statusCode, body: String(payload) });
    const hook = beforeAnswer[req.url];
    delete beforeAnswer[req.url]; // once: recovery itself calls the wallet too
    await hook?.();
    return payload;
  });
  const url = await wallet.listen({ port: 0, host: '127.0.0.1' });
  const options = { url, timeoutMs: GAME_TIMEOUT_MS, retryBaseMs: 5 };
  const game = buildApp(gamePool, 'silent', options);
  cleanups.push(() => walletPool.end(), () => gamePool.end(), () => wallet.close(), () => game.close());

  const playerId = `player-${randomUUID()}`;
  const dep = await wallet.inject({
    method: 'POST',
    url: `/players/${playerId}/deposit`,
    payload: { transactionId: randomUUID(), amount: 1000, currency: 'EUR' },
  });
  expect(dep.statusCode).toBe(200);

  // One tap on "bet". Send the same requestId again to retry it.
  const tap = (requestId: string, amount = 100, player = playerId) =>
    game.inject({
      method: 'POST',
      url: '/rounds',
      payload: { requestId, playerId: player, bet: { amount, currency: 'EUR' } },
    });
  const play = async (bet = 100) => {
    const res = await tap(randomUUID(), bet);
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  // Treats every unfinished round as stale. Only this file plays rounds in the test database.
  const recover = () => recoverRounds({ pool: gamePool, wallet: options }, game.log, 0);
  return { playerId, play, tap, responses, wallet, recover, gamePool };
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

describe('recovery after a game server crash', () => {
  // Leaves a round exactly as a crash would: the saved row, plus the wallet calls made before it.
  async function crashedRound(
    { playerId, wallet }: Awaited<ReturnType<typeof start>>,
    saved: { status: string; win: number | null },
    calls: Array<'debit' | 'credit' | 'rollback'>,
  ) {
    const { rows } = await pool.query(
      `INSERT INTO game.rounds (request_id, player_id, currency, bet, status, win)
       VALUES ('tap-1', $1, 'EUR', 100, $2, $3) RETURNING *`,
      [playerId, saved.status, saved.win],
    );
    const roundId: string = rows[0].round_id;
    const bodies = {
      debit: { transactionId: rows[0].debit_tx_id, roundId, playerId, amount: 100, currency: 'EUR' },
      credit: { transactionId: rows[0].credit_tx_id, roundId, playerId, amount: saved.win, currency: 'EUR' },
      rollback: { transactionId: rows[0].rollback_tx_id, originalTransactionId: rows[0].debit_tx_id, roundId, playerId },
    };
    const send = (call: keyof typeof bodies) => wallet.inject({ method: 'POST', url: `/${call}`, payload: bodies[call] });
    for (const call of calls) expect((await send(call)).statusCode).toBe(200);
    return { roundId, send };
  }

  async function savedRound(playerId: string) {
    const { rows } = await pool.query('SELECT round_id, status, win FROM game.rounds WHERE player_id = $1', [playerId]);
    expect(rows).toHaveLength(1);
    return rows[0] as { round_id: string; status: string; win: string | null };
  }

  it.each([
    { crash: 'before the debit was booked', status: 'debiting', win: null, calls: [], ends: 'rolled_back', entries: ['rollback 0'], balance: 1000 },
    { crash: 'after the debit was booked', status: 'debiting', win: null, calls: ['debit'], ends: 'rolled_back', entries: ['debit -100', 'rollback 100'], balance: 1000 },
    { crash: 'before the win was paid', status: 'crediting', win: 200, calls: ['debit'], ends: 'completed', entries: ['debit -100', 'credit 200'], balance: 1100 },
    { crash: 'after the win was paid', status: 'crediting', win: 200, calls: ['debit', 'credit'], ends: 'completed', entries: ['debit -100', 'credit 200'], balance: 1100 },
    { crash: 'before the rollback was booked', status: 'rolling_back', win: null, calls: ['debit'], ends: 'rolled_back', entries: ['debit -100', 'rollback 100'], balance: 1000 },
    { crash: 'after the rollback was booked', status: 'rolling_back', win: null, calls: ['debit', 'rollback'], ends: 'rolled_back', entries: ['debit -100', 'rollback 100'], balance: 1000 },
  ] as const)('crash $crash', async ({ status, win, calls, ends, entries, balance }) => {
    const env = await start();
    const { roundId } = await crashedRound(env, { status, win }, [...calls]);
    // The app gets no answer and asks again: first too early, later with the recovered result.
    const early = await env.tap('tap-1');
    expect({ code: early.statusCode, body: early.json() }).toEqual({ code: 202, body: { status: 'pending', roundId } });
    await Promise.all([env.recover(), env.recover()]); // two game servers at once
    await env.recover(); // nothing left to do

    expect((await env.tap('tap-1')).json()).toMatchObject({ status: ends, roundId, balance: { amount: balance } });
    expect((await savedRound(env.playerId)).status).toBe(ends);
    expect(await entriesOfRound(roundId)).toEqual(entries);
    expect(await balanceOf(env.playerId)).toBe(balance);
  });

  it('rejects a debit that was still on its way when the round was recovered', async () => {
    const env = await start();
    const { roundId, send } = await crashedRound(env, { status: 'debiting', win: null }, []);
    await env.recover();

    expect((await send('debit')).json().error.code).toBe('TRANSACTION_ROLLED_BACK');
    expect(await entriesOfRound(roundId)).toEqual(['rollback 0']);
  });

  it('keeps the round and tries again when the wallet does not answer', async () => {
    const random = script([0.99, 0]); // the debit passes, the first credit gets a 500
    const env = await start({ errorRate: 0.5, random });
    const { roundId } = await crashedRound(env, { status: 'crediting', win: 200 }, ['debit']);
    await env.recover();
    expect((await savedRound(env.playerId)).status).toBe('crediting');

    await env.recover();
    expect((await savedRound(env.playerId)).status).toBe('completed');
    expect(await entriesOfRound(roundId)).toEqual(['debit -100', 'credit 200']);
  });

  it('reports how long the oldest round has been open, whatever recovery already tried', async () => {
    const env = await start({ errorRate: 0.5, random: script([0.99, 0]) }); // the debit passes, the first credit gets a 500
    const report = async () => {
      const info = vi.fn();
      await reportOpenRounds(env.gamePool, { info });
      expect(info).toHaveBeenCalledWith(expect.anything(), 'open rounds');
      return info.mock.calls[0]![0];
    };
    await env.recover(); // finishes what other tests left open
    expect(await report()).toEqual({ open: 0, oldestSeconds: 0 });

    const { roundId } = await crashedRound(env, { status: 'crediting', win: 200 }, ['debit']);
    await pool.query("UPDATE game.rounds SET created_at = now() - interval '5 minutes' WHERE round_id = $1", [roundId]);
    await env.recover(); // fails, and renews updated_at
    const { open, oldestSeconds } = await report();
    expect(open).toBe(1);
    expect(oldestSeconds).toBeGreaterThanOrEqual(300);
    expect(oldestSeconds).toBeLessThan(310);

    await env.recover();
    expect(await report()).toEqual({ open: 0, oldestSeconds: 0 });
  });

  it('marks the round rejected when the player does not exist', async () => {
    const env = await start();
    const nobody = `nobody-${randomUUID()}`;
    await pool.query(
      "INSERT INTO game.rounds (request_id, player_id, currency, bet) VALUES ('tap-1', $1, 'EUR', 100)",
      [nobody],
    );
    await env.recover();
    const res = await env.tap('tap-1', 100, nobody);
    expect(res.json()).toMatchObject({ status: 'rejected', error: { code: 'PLAYER_NOT_FOUND' } });
  });

  it('a live round that recovery took over during the debit is refunded, never paid', async () => {
    const env = await start({}, { '/debit': () => env.recover() });
    const round = await env.play(100);

    expect(round.status).toBe('rolled_back');
    expect((await savedRound(env.playerId)).status).toBe('rolled_back');
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', 'rollback 100']);
    expect(await balanceOf(env.playerId)).toBe(1000);
  });

  it('a live round that recovery took over during the credit is paid once', async () => {
    const env = await start({}, { '/credit': () => env.recover() });
    const round = await env.play(100);

    expect(round.status).toBe('completed');
    expect((await savedRound(env.playerId)).win).toBe(String(round.win.amount));
    expect(await entriesOfRound(round.roundId)).toEqual(['debit -100', `credit ${round.win.amount}`]);
  });
});

describe('the same bet sent twice', () => {
  const countRounds = async (playerId: string) =>
    (await pool.query('SELECT 1 FROM game.rounds WHERE player_id = $1', [playerId])).rowCount;

  it.each([
    { result: 'a win', random: 0, win: 200, balance: 1100 },
    { result: 'a loss', random: 0.99, win: 0, balance: 900 },
  ])('repeats the answer after $result', async ({ random, win, balance }) => {
    const { playerId, play, tap } = await start();
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const first = await tap('tap-1');
    vi.restoreAllMocks();
    expect(first.json()).toMatchObject({ status: 'completed', win: { amount: win }, balance: { amount: balance } });

    await play(50); // the balance moves on, but the repeated answer must not
    const again = await tap('tap-1');
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(await countRounds(playerId)).toBe(2);
  });

  it('repeats a rejection, even when the bet could be paid by now', async () => {
    const { playerId, tap, wallet } = await start();
    const first = await tap('tap-1', 5000);
    expect(first.json()).toMatchObject({ status: 'rejected', error: { code: 'INSUFFICIENT_FUNDS' } });

    await wallet.inject({
      method: 'POST',
      url: `/players/${playerId}/deposit`,
      payload: { transactionId: randomUUID(), amount: 9000, currency: 'EUR' },
    });
    expect((await tap('tap-1', 5000)).json()).toEqual(first.json());
    expect((await tap('tap-2', 5000)).json().status).toBe('completed'); // a new tap plays
  });

  it('a rejection survives a crash before its rollback', async () => {
    const env = await start();
    await pool.query(
      `INSERT INTO game.rounds (request_id, player_id, currency, bet, status, error)
       VALUES ('tap-1', $1, 'EUR', 100, 'rolling_back', '{"code":"INSUFFICIENT_FUNDS","message":"no"}')`,
      [env.playerId],
    );
    await env.recover();
    expect((await env.tap('tap-1')).json()).toMatchObject({ status: 'rejected', error: { code: 'INSUFFICIENT_FUNDS' } });
  });

  it('10 copies at the same moment: one round, one debit', async () => {
    const { playerId, tap } = await start();
    const answers = await Promise.all(Array.from({ length: 10 }, () => tap('tap-1')));

    const played = answers.filter((a) => a.statusCode === 200);
    expect(played.length).toBeGreaterThan(0);
    expect(answers.every((a) => a.statusCode === 200 || a.statusCode === 202)).toBe(true);
    expect(new Set(answers.map((a) => a.json().roundId)).size).toBe(1);
    expect(await countRounds(playerId)).toBe(1);
    const { win, roundId } = played[0]!.json();
    expect(await entriesOfRound(roundId)).toEqual(['debit -100', `credit ${win.amount}`]);
  });

  it('refuses a different bet with the same requestId', async () => {
    const { playerId, tap } = await start();
    await tap('tap-1', 100);
    const res = await tap('tap-1', 200);
    expect({ status: res.statusCode, code: res.json().error.code }).toEqual({ status: 409, code: 'IDEMPOTENCY_CONFLICT' });
    expect(await countRounds(playerId)).toBe(1);
  });

  it('two players may use the same requestId', async () => {
    const a = await start();
    const b = await start();
    const [first, second] = [await a.tap('tap-1'), await b.tap('tap-1')];
    expect([first.json().status, second.json().status]).toEqual(['completed', 'completed']);
    expect(first.json().roundId).not.toBe(second.json().roundId);
  });

  it('needs a requestId', async () => {
    const { tap } = await start();
    const res = await tap(undefined as never);
    expect({ status: res.statusCode, code: res.json().error.code }).toEqual({ status: 400, code: 'VALIDATION_ERROR' });
  });
});
