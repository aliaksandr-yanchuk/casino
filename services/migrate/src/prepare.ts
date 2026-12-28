import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

const LOCK_ID = 727001; // any constant

// Each service keeps its migrations next to its code, and has its own table to remember them.
const SERVICES = [
  { name: 'wallet', table: 'schema_migrations' },
  { name: 'game', table: 'game_migrations' },
  { name: 'reporting', table: 'reporting_migrations' },
];

export interface Passwords {
  wallet_app: string;
  game_app: string;
  reporting_app: string;
}

// Brings the database up to date: tables, one login per service, and what each login may do.
// `pool` must belong to the owner of the tables. Safe to run again at any time.
export async function prepareDatabase(pool: pg.Pool, passwords: Passwords): Promise<string[]> {
  const applied: string[] = [];
  for (const { name, table } of SERVICES) {
    const files = await migrate(pool, new URL(`../../${name}/migrations/`, import.meta.url), table);
    applied.push(...files.map((file) => `${name}/${file}`));
  }
  const permissions = await readFile(new URL('../permissions.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('BEGIN'); // running services never see a moment without permissions
    for (const [login, password] of Object.entries(passwords)) {
      const { rowCount } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [login]);
      const verb = rowCount === 0 ? 'CREATE' : 'ALTER';
      await client.query(`${verb} ROLE ${pg.escapeIdentifier(login)} LOGIN PASSWORD ${pg.escapeLiteral(password)}`);
    }
    await client.query(permissions);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  return applied;
}

// Applies dir/*.sql in filename order, each in its own transaction, and remembers them in `table`.
// Returns the names of the files it applied.
async function migrate(pool: pg.Pool, dir: URL, table: string): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    // Two of these may run at the same moment: only one migrates.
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
