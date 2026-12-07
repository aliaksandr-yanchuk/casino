import { describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';

describe('game /health', () => {
  it('reports ok', async () => {
    const app = buildApp('silent');
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    await app.close();
  });
});
