import { randomUUID } from 'node:crypto';
import { trace } from '@opentelemetry/api';
import type { FastifyBaseLogger } from 'fastify';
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

const DEBIT_ATTEMPTS = 4; // the first try + 3 retries
const WIN_CHANCE = 0.45;
const WIN_MULTIPLIER = 2; // 0.45 × 2 = the game pays back 90% of bets on average
const FOREVER = Infinity;

// shortcut: pending rollbacks and credits are retried in this process's memory only; if the game
// server crashes mid-round the round stays open. Upgrade: write them to an outbox table first
// and let a recovery job finish them.
export async function playRound(wallet: WalletOptions, log: FastifyBaseLogger, req: RoundRequest): Promise<RoundResult> {
  const { playerId, bet } = req;
  const roundId = randomUUID();
  const debitTxId = randomUUID();
  const roundLog = log.child({ roundId, playerId });
  // On the /rounds request span: search Jaeger for casino.round_id=<roundId> to find this trace.
  trace.getActiveSpan()?.setAttributes({ 'casino.round_id': roundId, 'casino.player_id': playerId });

  const debit = await callWithRetries(wallet, roundLog, '/debit', {
    transactionId: debitTxId,
    roundId,
    playerId,
    amount: bet.amount,
    currency: bet.currency,
  }, DEBIT_ATTEMPTS);

  if (debit.kind !== 'ok') {
    // The debit is not confirmed, but an earlier attempt may still land (delayed or lost
    // response). Even after a clean 4xx, because the wallet doesn't store rejections.
    // The rollback either refunds it, or records a marker so a late copy is rejected.
    roundLog.warn({ debit }, 'debit not confirmed, rolling back');
    const rollback = await callWithRetries(wallet, roundLog, '/rollback', {
      transactionId: randomUUID(),
      originalTransactionId: debitTxId,
      roundId,
      playerId,
    }, FOREVER);

    if (debit.kind === 'rejected') {
      // e.g. PLAYER_NOT_FOUND: the rollback is rejected too, and nothing was booked.
      if (rollback.kind !== 'ok') roundLog.warn({ rollback }, 'rollback after a rejected debit was rejected too');
      return { status: 'rejected', roundId, error: debit.error };
    }
    return { status: 'rolled_back', roundId, balance: confirmed(rollback, 'rollback').balance };
  }

  const win = Math.random() < WIN_CHANCE ? bet.amount * WIN_MULTIPLIER : 0;
  // A credit closes the round and is never rolled back: retry until the wallet confirms it.
  const credit = await callWithRetries(wallet, roundLog, '/credit', {
    transactionId: randomUUID(),
    roundId,
    playerId,
    amount: win,
    currency: bet.currency,
  }, FOREVER);

  return {
    status: 'completed',
    roundId,
    bet,
    win: { amount: win, currency: bet.currency },
    balance: confirmed(credit, 'credit').balance,
  };
}

// Retried "forever" calls only return once the wallet answered; a 4xx there is a bug.
function confirmed(result: CallResult, what: string) {
  if (result.kind !== 'ok') throw new Error(`${what} was not accepted: ${JSON.stringify(result)}`);
  return result.body;
}
