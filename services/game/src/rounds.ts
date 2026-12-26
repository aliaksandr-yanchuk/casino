import { trace } from '@opentelemetry/api';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { Currency, MinorUnits, type Money } from '@casino/shared';
import { callWithRetries, type CallResult, type WalletOptions } from './wallet-client.ts';

export const RoundRequest = z.object({
  playerId: z.string().min(1).max(100),
  bet: z.object({ amount: MinorUnits.positive(), currency: Currency }),
});
export type RoundRequest = z.infer<typeof RoundRequest>;

export type RoundResult =
  | { status: 'completed'; roundId: string; bet: Money; win: Money; balance: Money }
  | { status: 'rejected'; roundId: string; error: { code: string; message: string } }
  | { status: 'rolled_back'; roundId: string; balance: Money };

export interface Game {
  pool: pg.Pool;
  wallet: WalletOptions;
}

type Status = 'debiting' | 'crediting' | 'rolling_back' | 'completed' | 'rolled_back' | 'rejected';

export interface RoundRow {
  round_id: string;
  player_id: string;
  currency: string;
  bet: string; // pg returns BIGINT as a string
  win: string | null;
  status: Status;
  debit_tx_id: string;
  credit_tx_id: string;
  rollback_tx_id: string;
}

const DEBIT_ATTEMPTS = 4; // the first try + 3 retries
const WIN_CHANCE = 0.45;
const WIN_MULTIPLIER = 2; // 0.45 × 2 = the game pays back 90% of bets on average
const FOREVER = Infinity;

// Each step is saved before it is sent to the wallet. If this process dies, or can't save a step
// and throws, recovery.ts finishes the round from the saved status.
export async function playRound(game: Game, log: FastifyBaseLogger, req: RoundRequest): Promise<RoundResult> {
  const { playerId, bet } = req;
  const { rows } = await game.pool.query<RoundRow>(
    'INSERT INTO game.rounds (player_id, currency, bet) VALUES ($1, $2, $3) RETURNING *',
    [playerId, bet.currency, bet.amount],
  );
  const round = rows[0]!;
  const roundId = round.round_id;
  const roundLog = log.child({ roundId, playerId });
  // On the /rounds request span: search Jaeger for casino.round_id=<roundId> to find this trace.
  trace.getActiveSpan()?.setAttributes({ 'casino.round_id': roundId, 'casino.player_id': playerId });

  const debit = await callWithRetries(game.wallet, roundLog, '/debit', {
    transactionId: round.debit_tx_id,
    roundId,
    playerId,
    amount: bet.amount,
    currency: bet.currency,
  }, DEBIT_ATTEMPTS);

  if (debit.kind === 'ok') {
    const win = Math.random() < WIN_CHANCE ? bet.amount * WIN_MULTIPLIER : 0;
    // The win is saved before it is paid: recovery must pay this amount, not draw a new one.
    if (await changeStatus(game.pool, roundId, 'debiting', 'crediting', win)) {
      const credit = await sendCredit(game, roundLog, { ...round, win: String(win) }, FOREVER);
      return {
        status: 'completed',
        roundId,
        bet,
        win: { amount: win, currency: bet.currency },
        balance: confirmed(credit, 'credit').balance,
      };
    }
    // This round was so slow that recovery took it over and is rolling it back. No win then.
  } else {
    await changeStatus(game.pool, roundId, 'debiting', 'rolling_back');
  }

  // The debit is not confirmed, but an earlier attempt may still land (delayed or lost
  // response). Even after a clean 4xx, because the wallet doesn't store rejections.
  // The rollback either refunds it, or records a marker so a late copy is rejected.
  roundLog.warn({ debit }, 'rolling back');
  const rollback = await sendRollback(game, roundLog, round, FOREVER, debit.kind === 'rejected' ? 'rejected' : 'rolled_back');
  const rejection = debit.kind === 'rejected' ? debit : rollback.kind === 'rejected' ? rollback : undefined;
  if (rejection) return { status: 'rejected', roundId, error: rejection.error };
  return { status: 'rolled_back', roundId, balance: confirmed(rollback, 'rollback').balance };
}

// A credit closes the round and is never rolled back.
export async function sendCredit(game: Game, log: FastifyBaseLogger, round: RoundRow, maxAttempts: number) {
  const credit = await callWithRetries(game.wallet, log, '/credit', {
    transactionId: round.credit_tx_id,
    roundId: round.round_id,
    playerId: round.player_id,
    amount: Number(round.win),
    currency: round.currency,
  }, maxAttempts);
  if (credit.kind === 'unknown') return credit;
  confirmed(credit, 'credit');
  await finish(game.pool, log, round.round_id, 'crediting', 'completed');
  return credit;
}

export async function sendRollback(
  game: Game,
  log: FastifyBaseLogger,
  round: RoundRow,
  maxAttempts: number,
  finalStatus: 'rolled_back' | 'rejected',
) {
  const rollback = await callWithRetries(game.wallet, log, '/rollback', {
    transactionId: round.rollback_tx_id,
    originalTransactionId: round.debit_tx_id,
    roundId: round.round_id,
    playerId: round.player_id,
  }, maxAttempts);
  if (rollback.kind === 'unknown') return rollback;
  // An unknown player has no account, so nothing was booked and there is nothing to roll back.
  const unknownPlayer = rollback.kind === 'rejected' && rollback.error.code === 'PLAYER_NOT_FOUND';
  if (!unknownPlayer) confirmed(rollback, 'rollback');
  await finish(game.pool, log, round.round_id, 'rolling_back', unknownPlayer ? 'rejected' : finalStatus);
  return rollback;
}

// Changes the status only if it is still `from`. A live round and recovery may both hold the same
// round; whoever changes the status first decides whether it is paid or rolled back.
async function changeStatus(pool: pg.Pool, roundId: string, from: Status, to: Status, win?: number): Promise<boolean> {
  const { rowCount } = await pool.query(
    'UPDATE game.rounds SET status = $3, win = COALESCE($4, win), updated_at = now() WHERE round_id = $1 AND status = $2',
    [roundId, from, to, win],
  );
  return rowCount === 1;
}

// The wallet has confirmed, so the player gets the result even if this last save fails.
// Recovery then repeats the wallet call, which changes nothing, and saves again.
async function finish(pool: pg.Pool, log: FastifyBaseLogger, roundId: string, from: Status, to: Status) {
  try {
    await changeStatus(pool, roundId, from, to);
  } catch (err) {
    log.warn({ err }, 'could not save the end of the round, leaving it to recovery');
  }
}

// A 4xx for a credit or rollback is a bug. The round stays unfinished, and recovery keeps logging it.
function confirmed(result: CallResult, what: string) {
  if (result.kind !== 'ok') throw new Error(`${what} was not accepted: ${JSON.stringify(result)}`);
  return result.body;
}
