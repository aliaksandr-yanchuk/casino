import { trace } from '@opentelemetry/api';
import type { FastifyBaseLogger } from 'fastify';
import { startLoop } from '@casino/shared';
import { sendCredit, sendRollback, type Game, type RoundRow } from './rounds.ts';

// Longer than a round can normally stay in `debiting` (4 attempts of 1 s plus backoff), so live
// rounds are left alone. If one is slower, it is refunded: correct, but annoying for the player.
const STALE_MS = 10_000;
const INTERVAL_MS = 2000;

// Finishes rounds that a crashed (or stuck) game server left behind. Safe to run in every game
// server at once. One wallet attempt per round: if it fails, the round is stale again later.
export async function recoverRounds(game: Game, log: FastifyBaseLogger, staleMs = STALE_MS): Promise<void> {
  // Claims the rounds: the new updated_at hides them from other servers, and `rolling_back` stops a
  // live round from paying out. We can't tell if a debit was booked, so it is always rolled back.
  const { rows } = await game.pool.query<RoundRow>(
    `WITH stale AS MATERIALIZED (
       SELECT round_id FROM game.rounds
        WHERE status IN ('debiting', 'crediting', 'rolling_back')
          AND updated_at < now() - $1::float8 * interval '1 millisecond'
        ORDER BY updated_at LIMIT 100
        FOR UPDATE SKIP LOCKED
     )
     UPDATE game.rounds r
        SET status = CASE r.status WHEN 'debiting' THEN 'rolling_back' ELSE r.status END, updated_at = now()
       FROM stale WHERE r.round_id = stale.round_id
     RETURNING r.*`,
    [staleMs],
  );
  await Promise.all(rows.map((round) => recoverRound(game, log, round)));
}

async function recoverRound(game: Game, log: FastifyBaseLogger, round: RoundRow): Promise<void> {
  const roundLog = log.child({ roundId: round.round_id, playerId: round.player_id });
  const attributes = { 'casino.round_id': round.round_id, 'casino.player_id': round.player_id };
  await tracer.startActiveSpan('recover round', { attributes }, async (span) => {
    try {
      const answered =
        round.status === 'crediting'
          ? await sendCredit(game, roundLog, round, 1)
          : await sendRollback(game, roundLog, round, 1);
      if (answered) roundLog.info({ from: round.status }, 'round recovered');
    } catch (err) {
      roundLog.error({ err }, 'round cannot be recovered');
    } finally {
      span.end();
    }
  });
}

export function startRecovery(game: Game, log: FastifyBaseLogger): () => Promise<void> {
  return startLoop('recovery', INTERVAL_MS, log, () => recoverRounds(game, log));
}

const tracer = trace.getTracer('game');
