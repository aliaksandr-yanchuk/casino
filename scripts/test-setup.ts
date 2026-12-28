import pg from 'pg';
import { prepareDatabase } from '../services/migrate/src/prepare.ts';

// Vitest global setup: start with an empty test database, so that rounds left unfinished by an
// earlier failed run can't disturb the recovery tests.
export async function setup() {
  const url = new URL(process.env.DATABASE_URL!);
  const name = url.pathname.slice(1);
  const admin = new pg.Client({ connectionString: new URL('/postgres', url).href });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const pool = new pg.Pool({ connectionString: url.href });
  try {
    await prepareDatabase(pool, { wallet_app: 'wallet_app', game_app: 'game_app', reporting_app: 'reporting_app' });
  } finally {
    await pool.end();
  }
}
