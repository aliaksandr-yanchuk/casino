import pg from 'pg';
import { migrate } from '../packages/shared/src/index.ts';

// Vitest global setup: create the test database if needed and bring both schemas up to date.
export async function setup() {
  const url = new URL(process.env.DATABASE_URL!);
  const name = url.pathname.slice(1);
  const admin = new pg.Client({ connectionString: new URL('/postgres', url).href });
  await admin.connect();
  const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (rowCount === 0) await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
  await admin.end();

  const pool = new pg.Pool({ connectionString: url.href });
  try {
    await migrate(pool, new URL('../services/wallet/migrations/', import.meta.url), 'schema_migrations');
    await migrate(pool, new URL('../services/game/migrations/', import.meta.url), 'game_migrations');
  } finally {
    await pool.end();
  }
}
