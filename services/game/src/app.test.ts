import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';

describe('game /health', () => {
  it('reports ok', async () => {
    const app = buildApp(new pg.Pool(), 'silent', { url: 'http://127.0.0.1:1', timeoutMs: 100, retryBaseMs: 1 });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });
});
