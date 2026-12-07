import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { config } from './config.ts';

describe('wallet /health', () => {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  const app = buildApp(pool, 'silent');
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('reports ok when Postgres is reachable', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', db: 'ok' });
  });

  it('reports 503 when Postgres is not reachable', async () => {
    const badPool = new pg.Pool({ connectionString: 'postgres://x:x@localhost:1/x' });
    const badApp = buildApp(badPool, 'silent');
    const res = await badApp.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    await badApp.close();
    await badPool.end();
  });
});
