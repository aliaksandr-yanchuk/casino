import net from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { dbLimits } from '@casino/shared';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { closeTestApp, ledgerState, moneyBody, newFundedPlayer, newId, pool as otherPool } from './test-helpers.ts';

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
afterAll(closeTestApp);

// A wallet whose database connections can be found by name, and cut or watched from outside.
function start(options: pg.PoolConfig = {}) {
  const name = newId('db-failure');
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, ...dbLimits, ...options, application_name: name });
  const app = buildApp(pool, 'silent');
  cleanups.push(() => pool.end(), () => app.close());
  const post = (body: object) => app.inject({ method: 'POST', url: '/debit', payload: body });
  const get = async (url: string) => (await app.inject({ method: 'GET', url })).statusCode;
  return { name, pool, post, get };
}

const cutConnections = (name: string) =>
  otherPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [name]);

// Holds the player's row lock, so a debit gets stuck inside its transaction. Returns the unlock.
async function lockPlayer(playerId: string): Promise<() => Promise<void>> {
  const blocker = await otherPool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM accounts WHERE player_id = $1 FOR UPDATE', [playerId]);
  return async () => {
    await blocker.query('ROLLBACK');
    blocker.release();
  };
}

const waitUntilStuck = (name: string) =>
  expect
    .poll(async () => {
      const { rowCount } = await otherPool.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
        [name],
      );
      return rowCount;
    })
    .toBe(1);

// Sits between the wallet and Postgres. When silent, connections stay open but nothing gets through.
async function startProxy() {
  const db = new URL(config.DATABASE_URL);
  const viaProxy = new URL(db);
  const proxy = { silent: false, url: '' };
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(db.port || 5432), db.hostname);
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      from.on('data', (bytes) => proxy.silent || to.write(bytes));
      from.on('close', () => to.destroy());
      from.on('error', () => {});
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  viaProxy.hostname = '127.0.0.1';
  viaProxy.port = String((server.address() as net.AddressInfo).port);
  proxy.url = viaProxy.href;
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return proxy;
}

// An unhandled 'error' event would crash the wallet; here it makes Vitest fail the run.
describe('the database connection is cut', () => {
  it('survives when the connection is idle', async () => {
    const { name, pool, get } = start();
    expect(await get('/ready')).toBe(200);
    expect((await cutConnections(name)).rowCount).toBe(1);
    await expect.poll(() => pool.totalCount).toBe(0);
    expect(await get('/ready')).toBe(200);
  });

  it('survives in the middle of a debit, and the retry books it once', async () => {
    const { name, post } = start();
    const playerId = await newFundedPlayer(1000);
    const body = moneyBody(playerId, 100);
    const unlock = await lockPlayer(playerId);
    const first = post(body);
    await waitUntilStuck(name);
    await cutConnections(name);
    expect((await first).statusCode).toBe(500);
    await unlock();

    expect((await post(body)).statusCode).toBe(200);
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
  });
});

describe('the database does not answer in time', () => {
  it('goes silent during a debit: 500, the connection is thrown away, the retry books it once', async () => {
    const proxy = await startProxy();
    const { name, pool, post, get } = start({ connectionString: proxy.url, query_timeout: 300, connectionTimeoutMillis: 300 });
    const playerId = await newFundedPlayer(1000);
    const body = moneyBody(playerId, 100);
    const unlock = await lockPlayer(playerId);
    const first = post(body);
    await waitUntilStuck(name);
    proxy.silent = true;
    expect((await first).statusCode).toBe(500);
    expect(pool.totalCount).toBe(0); // never reused: its transaction was still open
    expect(await get('/health')).toBe(200);
    expect(await get('/ready')).toBe(503);

    await unlock();
    proxy.silent = false;
    expect((await post(body)).statusCode).toBe(200);
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
  });

  it('a debit that waits too long for the row lock is stopped by Postgres and books nothing', async () => {
    const { pool, post } = start({ statement_timeout: 300 });
    const playerId = await newFundedPlayer(1000);
    const body = moneyBody(playerId, 100);
    const unlock = await lockPlayer(playerId);
    expect((await post(body)).statusCode).toBe(500);
    expect(pool.totalCount).toBe(0);
    await unlock();
    expect(await ledgerState(playerId)).toEqual({ balance: 1000, entries: 1 });

    expect((await post(body)).statusCode).toBe(200);
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
  });

  it('a refused debit keeps its connection', async () => {
    const { pool, post } = start();
    const playerId = await newFundedPlayer(50);
    expect((await post(moneyBody(playerId, 100))).statusCode).toBe(422);
    expect({ total: pool.totalCount, idle: pool.idleCount }).toEqual({ total: 1, idle: 1 });
  });
});
