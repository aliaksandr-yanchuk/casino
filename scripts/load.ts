import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
  const expected = new Map<string, number>(); // player → balance according to the game server
  for (let i = 0; i < PLAYERS; i++) {
    const playerId = `${prefix}${i}`;
    await request(`${WALLET}/players/${playerId}/deposit`, {
      transactionId: `dep-${playerId}`, amount: DEPOSIT, currency: 'EUR',
    });
    expected.set(playerId, DEPOSIT);
  }
  console.log(`${ROUNDS} rounds, ${PLAYERS} players (${prefix}*), ${CONCURRENCY} at a time`);

  const players = [...expected.keys()];
  const statuses: Record<string, number> = {};
  let started = 0;
  let finished = 0;
  let halfway: Promise<void> | undefined;
  const worker = async () => {
    while (started++ < ROUNDS) {
      const playerId = players[Math.floor(Math.random() * players.length)]!;
      const round = await request(`${GAME}/rounds`, { playerId, bet: { amount: BET, currency: 'EUR' } });
      statuses[round.status] = (statuses[round.status] ?? 0) + 1;
      if (round.status === 'completed') {
        expected.set(playerId, expected.get(playerId)! - BET + round.win.amount);
      }
      if (++finished === ROUNDS / 2) halfway = onHalfway?.();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  await halfway;
  console.log(`Rounds in ${((Date.now() - startedAt) / 1000).toFixed(1)} s:`, statuses);

  // Requests the game gave up on may still be running in the wallet; let them land first.
  await new Promise((r) => setTimeout(r, 3000));
  reportWalletCalls(prefix, startedAt);
  await runReconcile(prefix);

  // The ledger can be consistent and still wrong: compare it with what the game server told us.
  let wrong = 0;
  for (const [playerId, amount] of expected) {
    const { balance } = await request(`${WALLET}/players/${playerId}/balance`);
    if (balance.amount === amount) continue;
    wrong++;
    console.log(`  player ${playerId}: wallet says ${balance.amount}, game results add up to ${amount}`);
  }
  console.log(`Game results vs wallet balances: ${wrong} mismatches`);
  if (wrong > 0) process.exitCode = 1;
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
