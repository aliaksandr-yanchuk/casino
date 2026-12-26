import { trace } from '@opentelemetry/api';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { Currency, fromDb, MinorUnits, type Money } from '@casino/shared';
import { callWithRetries, type CallResult, type WalletOptions } from './wallet-client.ts';

export const RoundRequest = z.object({
  requestId: z.string().min(1).max(100), // one per tap on "bet"; a retry sends the same one
  playerId: z.string().min(1).max(100),
  bet: z.object({ amount: MinorUnits.positive(), currency: Currency }),
});
export type RoundRequest = z.infer<typeof RoundRequest>;

export type RoundResult =
  | { status: 'completed'; roundId: string; bet: Money; win: Money; balance: Money }
  | { status: 'rejected'; roundId: string; error: { code: string; message: string } }
  | { status: 'rolled_back'; roundId: string; balance: Money }
  | { status: 'pending'; roundId: string }; // not finished yet: ask again with the same requestId

export class RequestConflictError extends Error {}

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
  balance: string | null; // after the round
  error: { code: string; message: string } | null; // why the bet was rejected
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
// and throws, recovery.ts finishes the round from the saved status, and the player's app gets the
// result by sending the same requestId again.
export async function playRound(game: Game, log: FastifyBaseLogger, req: RoundRequest): Promise<RoundResult> {
  const { requestId, playerId, bet } = req;
  const { rows } = await game.pool.query<RoundRow>(
    `INSERT INTO game.rounds (request_id, player_id, currency, bet) VALUES ($1, $2, $3, $4)
     ON CONFLICT (player_id, request_id) DO NOTHING RETURNING *`,
    [requestId, playerId, bet.currency, bet.amount],
  );
  const round = rows[0];
  if (!round) return repeatedRequest(game.pool, log, req);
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
    if (await changeStatus(game.pool, roundId, 'debiting', 'crediting', { win })) {
      await sendCredit(game, roundLog, { ...round, win: String(win) }, FOREVER);
      return savedResult(game.pool, roundId);
    }
    // This round was so slow that recovery took it over and is rolling it back. No win then.
  } else {
    const error = debit.kind === 'rejected' ? debit.error : null;
    if (await changeStatus(game.pool, roundId, 'debiting', 'rolling_back', { error })) round.error = error;
  }

  // The debit is not confirmed, but an earlier attempt may still land (delayed or lost
  // response). Even after a clean 4xx, because the wallet doesn't store rejections.
  // The rollback either refunds it, or records a marker so a late copy is rejected.
  roundLog.warn({ debit }, 'rolling back');
  await sendRollback(game, roundLog, round, FOREVER);
  return savedResult(game.pool, roundId);
}

// The app sent this requestId before: answer from the saved round and never play a second one.
async function repeatedRequest(pool: pg.Pool, log: FastifyBaseLogger, req: RoundRequest): Promise<RoundResult> {
  const { rows } = await pool.query<RoundRow>('SELECT * FROM game.rounds WHERE player_id = $1 AND request_id = $2', [
    req.playerId,
    req.requestId,
  ]);
  const round = rows[0]!;
  log.info({ roundId: round.round_id, playerId: req.playerId, status: round.status }, 'repeated request');
  if (round.bet !== String(req.bet.amount) || round.currency !== req.bet.currency) {
    throw new RequestConflictError(`Request ${req.requestId} was already used for a different bet`);
  }
  return resultOf(round);
}

async function savedResult(pool: pg.Pool, roundId: string): Promise<RoundResult> {
  const { rows } = await pool.query<RoundRow>('SELECT * FROM game.rounds WHERE round_id = $1', [roundId]);
  return resultOf(rows[0]!);
}

// Every answer is built from the saved round, so the first answer and a repeated one are the same.
function resultOf(round: RoundRow): RoundResult {
  const { round_id: roundId, currency } = round;
  switch (round.status) {
    case 'completed':
      return {
        status: 'completed',
        roundId,
        bet: fromDb(round.bet, currency),
        win: fromDb(round.win!, currency),
        balance: fromDb(round.balance!, currency),
      };
    case 'rolled_back':
      return { status: 'rolled_back', roundId, balance: fromDb(round.balance!, currency) };
    case 'rejected':
      return { status: 'rejected', roundId, error: round.error! };
    default:
      return { status: 'pending', roundId };
  }
}

// A credit closes the round and is never rolled back. Returns false if the wallet did not answer.
export async function sendCredit(game: Game, log: FastifyBaseLogger, round: RoundRow, maxAttempts: number): Promise<boolean> {
  const credit = await callWithRetries(game.wallet, log, '/credit', {
    transactionId: round.credit_tx_id,
    roundId: round.round_id,
    playerId: round.player_id,
    amount: Number(round.win),
    currency: round.currency,
  }, maxAttempts);
  if (credit.kind === 'unknown') return false;
  const balance = confirmed(credit, 'credit').balance.amount;
  await changeStatus(game.pool, round.round_id, 'crediting', 'completed', { balance });
  return true;
}

// Returns false if the wallet did not answer.
export async function sendRollback(game: Game, log: FastifyBaseLogger, round: RoundRow, maxAttempts: number): Promise<boolean> {
  const rollback = await callWithRetries(game.wallet, log, '/rollback', {
    transactionId: round.rollback_tx_id,
    originalTransactionId: round.debit_tx_id,
    roundId: round.round_id,
    playerId: round.player_id,
  }, maxAttempts);
  if (rollback.kind === 'unknown') return false;
  if (rollback.kind === 'rejected' && rollback.error.code === 'PLAYER_NOT_FOUND') {
    // An unknown player has no account, so nothing was booked and there is nothing to roll back.
    await changeStatus(game.pool, round.round_id, 'rolling_back', 'rejected', { error: rollback.error });
    return true;
  }
  const balance = confirmed(rollback, 'rollback').balance.amount;
  await changeStatus(game.pool, round.round_id, 'rolling_back', round.error ? 'rejected' : 'rolled_back', { balance });
  return true;
}

// Changes the status only if it is still `from`. A live round and recovery may both hold the same
// round; whoever changes the status first decides whether it is paid or rolled back.
async function changeStatus(
  pool: pg.Pool,
  roundId: string,
  from: Status,
  to: Status,
  save: { win?: number; balance?: number; error?: RoundRow['error'] },
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE game.rounds
        SET status = $3, win = COALESCE($4, win), balance = COALESCE($5, balance), error = COALESCE($6, error),
            updated_at = now()
      WHERE round_id = $1 AND status = $2`,
    [roundId, from, to, save.win, save.balance, save.error],
  );
  return rowCount === 1;
}

// A 4xx for a credit or rollback is a bug. The round stays unfinished, and recovery keeps logging it.
function confirmed(result: CallResult, what: string) {
  if (result.kind !== 'ok') throw new Error(`${what} was not accepted: ${JSON.stringify(result)}`);
  return result.body;
}
