import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { config } from './config.ts';

describe('wallet /health and /ready', () => {
  const pool = new pg.Pool({ connectionString: process.env.WALLET_DATABASE_URL });
  const app = buildApp(pool, 'silent');
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('is ready when Postgres is reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok' });
  });

  it('is alive but not ready when Postgres is not reachable', async () => {
    const badPool = new pg.Pool({ connectionString: 'postgres://x:x@localhost:1/x' });
    const badApp = buildApp(badPool, 'silent');
    expect((await badApp.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect((await badApp.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
    await badApp.close();
    await badPool.end();
  });
});
