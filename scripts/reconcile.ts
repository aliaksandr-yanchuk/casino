import pg from 'pg';

// Checks the ledger of every player whose ID starts with `prefix` ('' = everyone).
// Returns one line per problem; an empty list means the books balance.
export async function reconcile(pool: pg.Pool, prefix = ''): Promise<string[]> {
  const balances = await pool.query<{ player_id: string; balance: string; sum: string }>(
    `SELECT a.player_id, a.balance, COALESCE(SUM(e.amount), 0) AS sum
       FROM accounts a LEFT JOIN ledger_entries e USING (player_id)
      WHERE starts_with(a.player_id, $1)
      GROUP BY a.player_id
     HAVING a.balance <> COALESCE(SUM(e.amount), 0)`,
    [prefix],
  );
  // The UNIQUE constraint should make this impossible; this confirms it is doing its job.
  const doubleDebits = await pool.query<{ transaction_id: string; count: string }>(
    `SELECT transaction_id, COUNT(*) AS count FROM ledger_entries
      WHERE type = 'debit' AND starts_with(player_id, $1)
      GROUP BY transaction_id HAVING COUNT(*) > 1`,
    [prefix],
  );
  const badRounds = await pool.query<{ player_id: string; round_id: string; types: string }>(
    `SELECT player_id, round_id, string_agg(type, ', ' ORDER BY id) AS types FROM ledger_entries
      WHERE round_id IS NOT NULL AND starts_with(player_id, $1)
      GROUP BY player_id, round_id
     HAVING COUNT(*) FILTER (WHERE type IN ('credit', 'rollback')) <> 1`,
    [prefix],
  );
  return [
    ...balances.rows.map((r) => `(a) player ${r.player_id}: cached balance ${r.balance}, ledger sum ${r.sum}`),
    ...doubleDebits.rows.map((r) => `(b) transaction ${r.transaction_id}: debited ${r.count} times`),
    ...badRounds.rows.map((r) => `(c) round ${r.round_id} of ${r.player_id} did not end exactly once: ${r.types}`),
  ];
}

export const localDatabase = () =>
  new pg.Pool({ connectionString: process.env.DATABASE_URL ?? 'postgres://wallet:wallet@localhost:5432/wallet' });

// Prints the result; a mismatch makes the process exit with code 1.
export async function runReconcile(pool: pg.Pool, prefix = ''): Promise<void> {
  const { rows } = await pool.query<{ players: string; entries: string }>(
    `SELECT (SELECT COUNT(*) FROM accounts WHERE starts_with(player_id, $1)) AS players,
            (SELECT COUNT(*) FROM ledger_entries WHERE starts_with(player_id, $1)) AS entries`,
    [prefix],
  );
  const problems = await reconcile(pool, prefix);
  console.log(`\nReconciliation: ${rows[0]!.players} players, ${rows[0]!.entries} ledger entries`);
  for (const problem of problems) console.log(`  ${problem}`);
  console.log(`  ${problems.length} mismatches`);
  if (problems.length > 0) process.exitCode = 1;
}

if (import.meta.main) {
  const pool = localDatabase();
  await runReconcile(pool, process.argv[2]).finally(() => pool.end());
}
