import type pg from 'pg';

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
