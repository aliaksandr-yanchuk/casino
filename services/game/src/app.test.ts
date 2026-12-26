import pg from 'pg';
import { expect, it } from 'vitest';
import { buildApp } from './app.ts';

it('is alive but not ready when Postgres is not reachable', async () => {
  const pool = new pg.Pool({ connectionString: 'postgres://x:x@localhost:1/x' });
  const app = buildApp(pool, 'silent', { url: 'http://127.0.0.1:1', timeoutMs: 100, retryBaseMs: 1 });
  expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  expect((await app.inject({ method: 'GET', url: '/ready' })).statusCode).toBe(503);
  await app.close();
  await pool.end();
});
