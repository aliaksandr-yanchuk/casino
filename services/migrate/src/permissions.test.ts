import pg from 'pg';
import { afterAll, expect, it } from 'vitest';
import { prepareDatabase } from './prepare.ts';

const pools = {
  owner: new pg.Pool({ connectionString: process.env.DATABASE_URL }),
  wallet: new pg.Pool({ connectionString: process.env.WALLET_DATABASE_URL }),
  game: new pg.Pool({ connectionString: process.env.GAME_DATABASE_URL }),
  reporting: new pg.Pool({ connectionString: process.env.REPORTING_DATABASE_URL }),
};
afterAll(() => Promise.all(Object.values(pools).map((pool) => pool.end())));

// Everything the service logins may do with tables. "UPDATE(x)" means only column x.
async function granted(): Promise<string[]> {
  const { rows } = await pools.owner.query<{ line: string }>(
    `SELECT grantee || ': ' || string_agg(privilege, ' ' ORDER BY privilege) || ' on ' || name AS line FROM (
       SELECT grantee, privilege_type AS privilege, table_schema || '.' || table_name AS name
         FROM information_schema.role_table_grants
       UNION ALL
       SELECT c.grantee, c.privilege_type || '(' || c.column_name || ')', c.table_schema || '.' || c.table_name
         FROM information_schema.role_column_grants c
        WHERE NOT EXISTS (SELECT FROM information_schema.role_table_grants t
                           WHERE (t.grantee, t.privilege_type, t.table_schema, t.table_name)
                               = (c.grantee, c.privilege_type, c.table_schema, c.table_name))
     ) p WHERE grantee LIKE '%\\_app' OR grantee = 'PUBLIC' AND name NOT LIKE 'pg\\_catalog.%' AND name NOT LIKE 'information\\_schema.%'
     GROUP BY grantee, name ORDER BY line`,
  );
  return rows.map((r) => r.line);
}

const EXPECTED = [
  'game_app: INSERT SELECT UPDATE on game.rounds',
  'reporting_app: INSERT SELECT UPDATE on reporting.player_totals',
  'reporting_app: INSERT SELECT on reporting.handled_events',
  'wallet_app: INSERT SELECT UPDATE(balance) on public.accounts',
  'wallet_app: INSERT SELECT UPDATE(sent_at) on public.outbox',
  'wallet_app: INSERT SELECT on public.ledger_entries',
];

it('each service has exactly the permissions it needs', async () => {
  expect(await granted()).toEqual(EXPECTED);
});

it('takes away permissions that are not in permissions.sql', async () => {
  await pools.owner.query('GRANT DELETE ON ledger_entries TO reporting_app');
  expect(await granted()).not.toEqual(EXPECTED);
  // Logins exist once for all databases, so these must be the passwords that everyone else uses.
  await prepareDatabase(pools.owner, { wallet_app: 'wallet_app', game_app: 'game_app', reporting_app: 'reporting_app' });
  expect(await granted()).toEqual(EXPECTED);
});

it('no service login has special powers', async () => {
  const { rows } = await pools.owner.query(
    `SELECT rolname FROM pg_roles WHERE rolname LIKE '%\\_app'
        AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication) ORDER BY 1`,
  );
  expect(rows.map((r) => r.rolname)).toEqual(['game_app', 'reporting_app', 'wallet_app']);
});

it.each([
  ['wallet', 'UPDATE ledger_entries SET amount = 1'],
  ['wallet', 'DELETE FROM ledger_entries'],
  ['wallet', 'TRUNCATE ledger_entries CASCADE'],
  ['wallet', 'ALTER TABLE ledger_entries DISABLE TRIGGER ALL'],
  ['wallet', 'DROP TRIGGER ledger_entries_no_update_delete ON ledger_entries'],
  ['wallet', "UPDATE accounts SET currency = 'USD'"],
  ['wallet', 'SELECT * FROM game.rounds'],
  ['wallet', 'CREATE TABLE mine (id int)'],
  ['game', 'SELECT * FROM accounts'],
  ['game', 'UPDATE accounts SET balance = 1'],
  ['game', 'INSERT INTO ledger_entries DEFAULT VALUES'],
  ['game', 'DELETE FROM game.rounds'],
  ['reporting', 'SELECT * FROM ledger_entries'],
  ['reporting', 'UPDATE accounts SET balance = 1'],
  ['reporting', 'SELECT * FROM game.rounds'],
] as const)('%s may not: %s', async (service, sql) => {
  await expect(pools[service].query(sql)).rejects.toThrow(/permission denied|must be owner/);
});
