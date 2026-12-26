import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { runReconcile } from './reconcile.ts';

const WALLET = 'http://localhost:3001';
const GAME = 'http://localhost:3002';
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
  let started = 0;
  let finished = 0;
  let halfway: Promise<void> | undefined;
  const worker = async () => {
    while (started++ < ROUNDS) {
      const playerId = players[Math.floor(Math.random() * players.length)]!;
      // Without an answer (the game server or its database is down) wait, then play a new round.
      let round;
      while (!(round = await playRound(playerId))) await new Promise((r) => setTimeout(r, 500));
      answers.set(round.roundId, summary(round.status, round.win?.amount));
      if (++finished === ROUNDS / 2) halfway = onHalfway?.();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await halfway;
  console.log(`${answers.size} rounds answered in ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);

  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL ?? 'postgres://wallet:wallet@localhost:5432/wallet',
  });
  const rounds = await finishedRounds(pool, prefix);
  await pool.end();
  // Requests the game gave up on may still be running in the wallet; let them land first.
  await new Promise((r) => setTimeout(r, 3000));
  console.log('All rounds:           ', count(rounds.map((r) => r.status)));
  console.log('  of these, no answer:', count(rounds.filter((r) => !answers.has(r.round_id)).map((r) => r.status)));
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
  if (wrong > 0 || broken.length > 0) process.exitCode = 1;
}

async function playRound(playerId: string) {
  try {
    return await request(`${GAME}/rounds`, { playerId, bet: { amount: BET, currency: 'EUR' } });
  } catch {
    return undefined;
  }
}

interface SavedRound {
  round_id: string;
  player_id: string;
  status: string;
  win: string | null;
}

// Waits until the game server's recovery has finished every round, and returns them all.
async function finishedRounds(pool: pg.Pool, prefix: string): Promise<SavedRound[]> {
  for (let i = 0; i < 60; i++) {
    const { rows } = await pool.query<SavedRound>(
      'SELECT round_id, player_id, status, win FROM game.rounds WHERE starts_with(player_id, $1)',
      [prefix],
    );
    if (rows.every((r) => ['completed', 'rolled_back', 'rejected'].includes(r.status))) return rows;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('Some rounds are still unfinished after 60 s');
}

const summary = (status: string, win?: number | string) => (win === undefined ? status : `${status}, win ${win}`);

function count(statuses: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const status of statuses) counts[status] = (counts[status] ?? 0) + 1;
  return counts;
}

// Reads the game server's "wallet call" log lines: one per HTTP attempt, retries included.
function reportWalletCalls(prefix: string, startedAt: number): void {
  const since = new Date(startedAt - 60_000).toISOString();
  const logs = execFileSync('docker', ['compose', 'logs', '--no-log-prefix', '--since', since, 'game'], {
    encoding: 'utf8',
    maxBuffer: 1024 ** 3,
  });
  const calls = logs
    .split('\n')
    .filter((line) => line.includes('"msg":"wallet call"') && line.includes(`"playerId":"${prefix}`))
    .map((line) => JSON.parse(line) as { durationMs: number; outcome: string });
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
