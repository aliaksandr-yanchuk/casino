import { readdir, readFile } from 'node:fs/promises';
import type pg from 'pg';

const LOCK_ID = 727001; // any constant; shared by everyone who runs migrations

// Time limits for every pool that serves requests, so a database that goes silent (connections open,
// no answers) can't block them forever. Longer than the game server's 1 s timeout: a slow debit can
// still finish, and its retry gets the saved result.
export const dbLimits = {
  max: 10, // connections per process; infra/tests checks that all of them fit into the database's limit
  connectionTimeoutMillis: 2000, // to get a connection, including waiting for a free one
  statement_timeout: 2000, // Postgres stops the query itself, e.g. one that waits for a row lock
  query_timeout: 3000, // we stop waiting: Postgres would have answered by now, so it is silent
  idle_in_transaction_session_timeout: 5000, // Postgres frees the row locks of a wallet that vanished
};

// Without 'error' listeners, a lost database connection would crash the process. The one on each
// client also covers connections in use; the pool drops broken ones and opens new ones.
export function surviveLostConnections(pool: pg.Pool, log: { warn(obj: object, msg: string): void }): void {
  pool.on('connect', (client) => client.on('error', (err) => log.warn({ err }, 'database connection lost')));
  pool.on('error', () => {}); // the same error again, for idle connections: already logged above
}

// Applies dir/*.sql in filename order, each in its own transaction, and remembers them in `table`
// (one per service, because the services share a database). Returns the names of the files it applied.
export async function migrate(pool: pg.Pool, dir: URL, table: string): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    // Several processes may start at the same moment: only one migrates.
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await client.query(`CREATE TABLE IF NOT EXISTS ${table} (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const { rows } = await client.query<{ name: string }>(`SELECT name FROM ${table}`);
    const done = new Set(rows.map((r) => r.name));
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      if (done.has(file)) continue;
      const sql = await readFile(new URL(file, dir), 'utf8');
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query(`INSERT INTO ${table} (name) VALUES ($1)`, [file]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed`, { cause: err });
      }
      applied.push(file);
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    client.release();
  }
}
