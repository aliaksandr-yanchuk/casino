import { DeleteMessageCommand, ReceiveMessageCommand, type Message, type SQSClient } from '@aws-sdk/client-sqs';
import type pg from 'pg';
import type { Logger } from 'pino';
import { WalletEvent } from '@casino/shared';

const WAIT_SECONDS = 2; // long polling: SQS holds the call open until a message arrives
const TIMEOUT_MS = 5000; // must be longer than WAIT_SECONDS

export interface Queue {
  sqs: Pick<SQSClient, 'send'>;
  url: string;
}

// Receives up to 10 messages and counts them. Returns true: the long poll was already the pause.
export async function consumeBatch(pool: pg.Pool, queue: Queue, log: Logger, waitSeconds = WAIT_SECONDS): Promise<boolean> {
  // Take nothing while our database is down. Every failed attempt counts towards the dead-letter
  // queue, which is for messages that can't be handled, not for our own outages.
  await pool.query('SELECT 1');
  const { Messages = [] } = await queue.sqs.send(
    new ReceiveMessageCommand({ QueueUrl: queue.url, MaxNumberOfMessages: 10, WaitTimeSeconds: waitSeconds }),
    { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
  );
  await Promise.all(Messages.map((message) => handleMessage(pool, queue, log, message)));
  return true;
}

async function handleMessage(pool: pg.Pool, queue: Queue, log: Logger, message: Message): Promise<void> {
  try {
    const event = WalletEvent.parse(JSON.parse(message.Body ?? ''));
    const counted = await countEvent(pool, event);
    if (!counted) log.info({ transactionId: event.transactionId, playerId: event.playerId }, 'duplicate event ignored');
    // Only now: if we crash before this line, the message comes back and is a harmless duplicate.
    await queue.sqs.send(
      new DeleteMessageCommand({ QueueUrl: queue.url, ReceiptHandle: message.ReceiptHandle }),
      { abortSignal: AbortSignal.timeout(TIMEOUT_MS) },
    );
  } catch (err) {
    // Not deleted, so SQS delivers it again, and after 5 attempts moves it to the dead-letter queue.
    log.error({ err, messageId: message.MessageId }, 'event not handled, it will come back');
  }
}

// Remembers the event and adds it to the totals in one statement, so both happen or neither does.
// Only sums, so the order of events doesn't matter. Returns false for a duplicate.
export async function countEvent(pool: pg.Pool, event: WalletEvent): Promise<boolean> {
  const { type, amount } = event;
  const { rowCount } = await pool.query(
    `WITH new_event AS (
       INSERT INTO reporting.handled_events (transaction_id) VALUES ($1)
       ON CONFLICT DO NOTHING RETURNING transaction_id
     )
     INSERT INTO reporting.player_totals AS t (player_id, currency, deposits, bets, refunds, wins)
     SELECT $2, $3, $4::bigint, $5::bigint, $6::bigint, $7::bigint FROM new_event
     ON CONFLICT (player_id, currency) DO UPDATE
       SET deposits = t.deposits + EXCLUDED.deposits, bets = t.bets + EXCLUDED.bets,
           refunds = t.refunds + EXCLUDED.refunds, wins = t.wins + EXCLUDED.wins`,
    [
      event.transactionId,
      event.playerId,
      event.currency,
      type === 'deposit' ? amount : 0,
      type === 'debit' ? -amount : 0,
      type === 'rollback' ? amount : 0,
      type === 'credit' ? amount : 0,
    ],
  );
  return rowCount === 1;
}
