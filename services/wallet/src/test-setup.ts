import pg from 'pg';
import { config } from './config.ts';
import { migrate } from './migrate.ts';

// Vitest global setup: bring the test database schema up to date once per run.
export async function setup() {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}
