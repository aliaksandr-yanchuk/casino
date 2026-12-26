import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runReconcile } from './reconcile.ts';

const WALLET = 'http://localhost:3001';
const GAME = 'http://localhost:3002';
const DEAD_LETTERS = 'http://localhost:9324/000000000000/wallet-events-dead';
const PLAYERS = 20;
const ROUNDS = 2000;
const CONCURRENCY = 60; // more than PLAYERS, so one player often has parallel rounds
const DEPOSIT = 1_000_000; // enough that no bet is refused
const BET = 100;
const TARGET_MS = 300;
const TARGET_RATE = 99.9;

async function request(url: string, body?: object) {
  const res = await fetch(url, body && {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url} answered ${res.status}: ${await res.text()}`);
  return res.json() as Promise<any>;
}

// Plays all rounds, calls onHalfway once in the middle, then reports and checks the results.
export async function runLoad(name: string, onHalfway?: () => Promise<void>): Promise<void> {
  const startedAt = Date.now();
  const prefix = `${name}-${randomUUID().slice(0, 8)}-`;
  const players = Array.from({ length: PLAYERS }, (_, i) => `${prefix}${i}`);
  for (const playerId of players) {
    await request(`${WALLET}/players/${playerId}/deposit`, {
      transactionId: `dep-${playerId}`, amount: DEPOSIT, currency: 'EUR',
    });
  }
  console.log(`${ROUNDS} rounds, ${PLAYERS} players (${prefix}*), ${CONCURRENCY} at a time`);

  const answers = new Map<string, string>(); // roundId → what the game server told the player
  let askedAgain = 0;
  let started = 0;
  let finished = 0;
  let halfway: Promise<void> | undefined;
  const worker = async () => {
    while (started++ < ROUNDS) {
      const playerId = players[Math.floor(Math.random() * players.length)]!;
      const { round, attempts } = await tapBet(playerId);
      if (attempts > 1) askedAgain++;
      answers.set(round.roundId, summary(round.status, round.win?.amount));
      if (++finished === ROUNDS / 2) halfway = onHalfway?.();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await halfway;
  console.log(`${ROUNDS} taps answered in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
  console.log(`  had to ask again:     ${askedAgain}`);

  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? 'postgres://wallet:wallet@localhost:5432/wallet',
  });
  const { rows: rounds } = await pool.query<SavedRound>(
    'SELECT round_id, player_id, status, win FROM game.rounds WHERE starts_with(player_id, $1)',
    [prefix],
  );
  // Requests the game gave up on may still be running in the wallet; let them land first.
  await new Promise((r) => setTimeout(r, 3000));
  const statuses: Record<string, number> = {};
  for (const { status } of rounds) statuses[status] = (statuses[status] ?? 0) + 1;
  console.log(`  rounds played:        ${rounds.length}`, statuses);
  reportWalletCalls(prefix, startedAt);
  await runReconcile(prefix);

  // The ledger can be consistent and still wrong: compare it with the rounds the game server saved,
  // and those with what it told the players.
  let wrong = 0;
  for (const playerId of players) {
    const { balance } = await request(`${WALLET}/players/${playerId}/balance`);
    const completed = rounds.filter((r) => r.player_id === playerId && r.status === 'completed');
    const amount = completed.reduce((sum, r) => sum + Number(r.win) - BET, DEPOSIT);
    if (balance.amount === amount) continue;
    wrong++;
    console.log(`  player ${playerId}: wallet says ${balance.amount}, saved rounds add up to ${amount}`);
  }
  console.log(`Saved rounds vs wallet balances: ${wrong} mismatches`);

  const saved = new Map(rounds.map((r) => [r.round_id, summary(r.status, r.win ?? undefined)]));
  const broken = [...answers].filter(([roundId, answer]) => saved.get(roundId) !== answer);
  for (const [roundId, answer] of broken) {
    console.log(`  round ${roundId}: player was told "${answer}", saved is "${saved.get(roundId)}"`);
  }
  console.log(`Answers vs saved rounds: ${broken.length} mismatches`);
  // One tap, one round: a retry must neither play a second round nor lose the first.
  const onePerTap = rounds.length === ROUNDS && answers.size === ROUNDS;
  console.log(`One round per tap: ${onePerTap ? 'yes' : `NO, ${ROUNDS} taps, ${rounds.length} rounds, ${answers.size} answered`}`);

  const reportingOk = await checkReporting(pool, prefix, startedAt);
  await pool.end();
  if (wrong > 0 || broken.length > 0 || !onePerTap || !reportingOk) process.exitCode = 1;
}

// Behaves like a player's app: one requestId per tap, sent again until there is a result.
async function tapBet(playerId: string) {
  const body = JSON.stringify({ requestId: randomUUID(), playerId, bet: { amount: BET, currency: 'EUR' } });
  for (let attempts = 1; attempts <= 120; attempts++) {
    const answer = await fetch(`${GAME}/rounds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
      .then(async (res) => ({ status: res.status, round: (await res.json()) as any }))
      .catch(() => undefined); // no answer: the game server is down or was killed
    if (answer?.status === 200) return { round: answer.round, attempts };
    if (answer && answer.status >= 400 && answer.status < 500) {
      throw new Error(`/rounds answered ${answer.status}: ${JSON.stringify(answer.round)}`);
    }
    await new Promise((r) => setTimeout(r, 500)); // pending, 5xx or no answer
  }
  throw new Error(`No result after 60 s for ${body}`);
}

interface SavedRound {
  round_id: string;
  player_id: string;
  status: string;
  win: string | null;
}

const summary = (status: string, win?: number | string) => (win === undefined ? status : `${status}, win ${win}`);

// Reporting works from events, so it runs behind. Wait until it has counted every ledger entry, then
// its totals must be exactly the ledger's.
async function checkReporting(pool: pg.Pool, prefix: string, startedAt: number): Promise<boolean> {
  const waitingSince = Date.now();
  let missing: number;
  for (;;) {
    const { rows } = await pool.query<{ missing: string }>(
      `SELECT COUNT(*) AS missing FROM ledger_entries e LEFT JOIN reporting.handled_events h USING (transaction_id)
        WHERE starts_with(e.player_id, $1) AND h.transaction_id IS NULL`,
      [prefix],
    );
    missing = Number(rows[0]!.missing);
    if (missing === 0 || Date.now() - waitingSince > 60_000) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  const { rows: wrong } = await pool.query(
    `SELECT player_id, l.bets AS ledger_bets, t.bets, l.refunds AS ledger_refunds, t.refunds, l.wins AS ledger_wins, t.wins
       FROM (SELECT player_id,
                    -SUM(amount) FILTER (WHERE type = 'debit') AS bets,
                    COALESCE(SUM(amount) FILTER (WHERE type = 'rollback'), 0) AS refunds,
                    SUM(amount) FILTER (WHERE type = 'credit') AS wins
               FROM ledger_entries WHERE starts_with(player_id, $1) GROUP BY player_id) l
       LEFT JOIN reporting.player_totals t USING (player_id)
      WHERE (l.bets, l.refunds, l.wins) IS DISTINCT FROM (t.bets, t.refunds, t.wins)`,
    [prefix],
  );
  const queueState = await fetch(`${DEAD_LETTERS}?Action=GetQueueAttributes&AttributeName.1=ApproximateNumberOfMessages`);
  const dead = Number(/<Value>(\d+)<\/Value>/.exec(await queueState.text())?.[1]);
  const duplicates = logLines('reporting', 'duplicate event ignored', prefix, startedAt).length;

  console.log(`\nReporting: caught up after another ${((Date.now() - waitingSince) / 1000).toFixed(1)} s`);
  console.log(`  events not counted:   ${missing}`);
  console.log(`  duplicates ignored:   ${duplicates}`);
  console.log(`  dead-letter queue:    ${dead}`);
  for (const row of wrong) console.log('  wrong totals:', row);
  console.log(`Reporting vs ledger: ${wrong.length} mismatches`);
  return missing === 0 && wrong.length === 0 && dead === 0;
}

// A service's JSON log lines with this message, about this run's players.
function logLines(service: string, msg: string, prefix: string, startedAt: number): any[] {
  const since = new Date(startedAt - 60_000).toISOString();
  const logs = execFileSync('docker', ['compose', 'logs', '--no-log-prefix', '--since', since, service], {
    encoding: 'utf8',
    maxBuffer: 1024 ** 3,
  });
  return logs
    .split('\n')
    .filter((line) => line.includes(`"msg":"${msg}"`) && line.includes(`"playerId":"${prefix}`))
    .map((line) => JSON.parse(line));
}

// Reads the game server's "wallet call" log lines: one per HTTP attempt, retries included.
function reportWalletCalls(prefix: string, startedAt: number): void {
  const calls: Array<{ durationMs: number; outcome: string }> = logLines('game', 'wallet call', prefix, startedAt);
  if (calls.length === 0) throw new Error('No "wallet call" lines in the game logs. Rebuild: docker compose up -d --build');

  const answered = calls.filter((c) => c.outcome !== 'unknown');
  const good = answered.filter((c) => c.durationMs < TARGET_MS);
  const goodRate = (good.length / calls.length) * 100;
  const durations = calls.map((c) => c.durationMs).sort((a, b) => a - b);
  const p95 = durations[Math.ceil(durations.length * 0.95) - 1]!;
  console.log(`\nWallet calls: ${calls.length} (each retry counts)`);
  console.log(`  answered:              ${((answered.length / calls.length) * 100).toFixed(2)}%`);
  console.log(`  answered in <${TARGET_MS} ms:    ${goodRate.toFixed(2)}%  target ${TARGET_RATE}%: ${goodRate >= TARGET_RATE ? 'met' : 'MISSED'}`);
  console.log(`  p95 latency:           ${p95} ms`);
}

if (import.meta.main) await runLoad('load');
