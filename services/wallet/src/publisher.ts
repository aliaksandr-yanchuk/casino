import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { startLoop, type WalletEvent } from '@casino/shared';
import { inTransaction } from './ledger.ts';

const BATCH = 10; // the most SQS accepts in one call
const REPORT_INTERVAL_MS = 30_000;
const SEND_TIMEOUT_MS = 2000; // below idle_in_transaction_session_timeout: we send inside a transaction

export interface Queue {
  sqs: Pick<SQSClient, 'send'>;
  url: string;
}

interface UnsentRow {
  id: string;
  transaction_id: string;
  player_id: string;
  round_id: string | null;
  type: WalletEvent['type'];
  amount: string;
  currency: string;
  created_at: Date;
}

// Sends one batch of unsent events. Returns true if there may be more.
//
// If we crash after sending but before COMMIT, the events are sent again: consumers must ignore a
// transactionId they have already handled. The other order could lose events, which nobody can repair.
export async function publishBatch(pool: pg.Pool, queue: Queue, log: FastifyBaseLogger): Promise<boolean> {
  return inTransaction(pool, async (client) => {
    // Picked by "not sent", not by "ID above the last one": a slow transaction can commit a lower ID
    // later. SKIP LOCKED lets several wallets publish at once without sending the same rows.
    const { rows } = await client.query<UnsentRow>(
      `SELECT e.id, e.transaction_id, e.player_id, e.round_id, e.type, e.amount, e.currency, e.created_at
         FROM outbox o JOIN ledger_entries e ON e.id = o.entry_id
        WHERE o.sent_at IS NULL
        ORDER BY o.entry_id LIMIT ${BATCH}
        FOR UPDATE OF o SKIP LOCKED`,
    );
    if (rows.length === 0) return false;

    const result = await queue.sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: queue.url,
        Entries: rows.map((row) => ({ Id: row.id, MessageBody: JSON.stringify(toEvent(row)) })),
      }),
      { abortSignal: AbortSignal.timeout(SEND_TIMEOUT_MS) },
    );
    // SQS can accept only a part of the batch. The rest stays unsent and is tried again.
    const sent = (result.Successful ?? []).map((entry) => entry.Id);
    if (result.Failed?.length) log.warn({ failed: result.Failed }, 'queue refused some events');
    await client.query('UPDATE outbox SET sent_at = now() WHERE entry_id = ANY($1::bigint[])', [sent]);
    return sent.length === BATCH;
  });
}

// infra/alarms.tf reads this log line: it raises an alarm if an event waits too long, or if the line stops
// coming. Looks at one row only, because after a long outage there may be millions.
export async function reportUnsentEvents(db: Pick<pg.Pool, 'query'>, log: Pick<FastifyBaseLogger, 'info'>): Promise<void> {
  const { rows } = await db.query<{ oldestSeconds: number }>(
    `SELECT COALESCE((
       SELECT EXTRACT(EPOCH FROM now() - e.created_at)
         FROM outbox o JOIN ledger_entries e ON e.id = o.entry_id
        WHERE o.sent_at IS NULL ORDER BY o.entry_id LIMIT 1
     ), 0)::int AS "oldestSeconds"`,
  );
  log.info(rows[0]!, 'unsent events');
}

// Not part of the publishing loop, so that it still reports when publishing hangs.
export function startUnsentEventsReport(pool: pg.Pool, log: FastifyBaseLogger): () => Promise<void> {
  return startLoop('unsent events report', REPORT_INTERVAL_MS, log, () => reportUnsentEvents(pool, log));
}

function toEvent(row: UnsentRow): WalletEvent {
  return {
    transactionId: row.transaction_id,
    playerId: row.player_id,
    roundId: row.round_id,
    type: row.type,
    amount: Number(row.amount),
    currency: row.currency,
    createdAt: row.created_at.toISOString(),
  };
}
