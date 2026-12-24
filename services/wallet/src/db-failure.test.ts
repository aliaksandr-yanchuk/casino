import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { closeTestApp, ledgerState, moneyBody, newFundedPlayer, newId, pool as otherPool } from './test-helpers.ts';

// An unhandled 'error' event would crash the wallet; here it makes Vitest fail the run.
describe('losing the database connection', () => {
  const name = newId('db-failure');
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, application_name: name });
  const app = buildApp(pool, 'silent');
  afterAll(async () => {
    await app.close();
    await pool.end();
    await closeTestApp();
  });

  const health = async () => (await app.inject({ method: 'GET', url: '/health' })).statusCode;
  const cutConnections = () =>
    otherPool.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [name]);

  it('survives when the connection is idle', async () => {
    expect(await health()).toBe(200);
    expect((await cutConnections()).rowCount).toBe(1);
    await expect.poll(() => pool.totalCount).toBe(0);
    expect(await health()).toBe(200);
  });

  it('survives in the middle of a debit, and the retry books it once', async () => {
    const playerId = await newFundedPlayer(1000);
    const debit = () => app.inject({ method: 'POST', url: '/debit', payload: body });
    const body = moneyBody(playerId, 100);

    // Hold the player's row lock, so the debit is stuck inside its transaction when we cut it.
    const blocker = await otherPool.connect();
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM accounts WHERE player_id = $1 FOR UPDATE', [playerId]);
    const first = debit();
    await expect
      .poll(async () => {
        const { rowCount } = await otherPool.query(
          "SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'",
          [name],
        );
        return rowCount;
      })
      .toBe(1);
    await cutConnections();
    expect((await first).statusCode).toBe(500);
    await blocker.query('ROLLBACK');
    blocker.release();

    expect((await debit()).statusCode).toBe(200);
    expect(await ledgerState(playerId)).toEqual({ balance: 900, entries: 2 });
  });
});
