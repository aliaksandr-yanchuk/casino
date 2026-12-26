import pg from 'pg';
import { migrate } from '../packages/shared/src/index.ts';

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
    await migrate(pool, new URL('../services/wallet/migrations/', import.meta.url), 'schema_migrations');
    await migrate(pool, new URL('../services/game/migrations/', import.meta.url), 'game_migrations');
    await migrate(pool, new URL('../services/reporting/migrations/', import.meta.url), 'reporting_migrations');
  } finally {
    await pool.end();
  }
}
