import { randomUUID } from 'node:crypto';
import { CreateQueueCommand, DeleteQueueCommand, ReceiveMessageCommand, type SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { WalletEvent } from '@casino/shared';
import { publishBatch, reportUnsentEvents, type Queue } from './publisher.ts';
import { app, closeTestApp, expectError, moneyBody, newFundedPlayer, newId, post, rollbackBody, walletPool } from './test-helpers.ts';

const sqs = new SQSClient({ endpoint: 'http://localhost:9324' });
const queue: Queue = { sqs, url: '' };
beforeAll(async () => {
  queue.url = (await sqs.send(new CreateQueueCommand({ QueueName: `test-${randomUUID()}` }))).QueueUrl!;
});
afterAll(async () => {
  await sqs.send(new DeleteQueueCommand({ QueueUrl: queue.url }));
  await closeTestApp();
});

// The outbox is shared with the test files running in parallel, so send everything there is...
async function publishAll(to: Queue = queue) {
  while (await publishBatch(walletPool, to, app.log));
}
// ...and look only at the events of one player.
const receivedFor = async (playerId: string) => (await receivedAll()).filter((e) => e.playerId === playerId);
async function receivedAll(): Promise<WalletEvent[]> {
  const events: WalletEvent[] = [];
  for (;;) {
    const { Messages } = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queue.url, MaxNumberOfMessages: 10 }));
    if (!Messages?.length) return events;
    events.push(...Messages.map((m) => JSON.parse(m.Body!)));
  }
}
async function unsent(playerId: string) {
  const { rowCount } = await walletPool.query(
    'SELECT 1 FROM outbox o JOIN ledger_entries e ON e.id = o.entry_id WHERE sent_at IS NULL AND player_id = $1',
    [playerId],
  );
  return rowCount;
}

it('sends one event per ledger entry, and none for refused or repeated requests', async () => {
  const playerId = await newFundedPlayer(1000);
  const won = moneyBody(playerId, 100);
  await post('/debit', won);
  await post('/debit', won); // a retry
  await post('/credit', moneyBody(playerId, 200, won.roundId));
  const cancelled = moneyBody(playerId, 50);
  await post('/debit', cancelled);
  await post('/rollback', rollbackBody(playerId, cancelled.roundId, cancelled.transactionId));
  expectError(await post('/debit', moneyBody(playerId, 9999)), 422, 'INSUFFICIENT_FUNDS');

  await publishAll();
  await publishAll(); // nothing left to send
  const events = await receivedFor(playerId);
  expect(events.map((e) => `${e.type} ${e.amount}`).sort()).toEqual(
    ['credit 200', 'debit -100', 'debit -50', 'deposit 1000', 'rollback 50'],
  );
  expect(events).toContainEqual(
    expect.objectContaining({ transactionId: won.transactionId, roundId: won.roundId, currency: 'EUR' }),
  );
});

it('two publishers at once do not send the same event', async () => {
  const playerId = await newFundedPlayer(1000);
  for (let i = 0; i < 30; i++) await post('/debit', moneyBody(playerId, 1));
  await Promise.all([publishAll(), publishAll(), publishAll()]);
  await publishAll();
  const ids = (await receivedFor(playerId)).map((e) => e.transactionId);
  expect({ sent: ids.length, different: new Set(ids).size }).toEqual({ sent: 31, different: 31 });
});

it('crash after sending, before marking: the same events are sent again', async () => {
  await newFundedPlayer(1000);
  const sentBeforeCrash: string[] = [];
  const send = async (command: SendMessageBatchCommand) => {
    await sqs.send(command);
    sentBeforeCrash.push(...command.input.Entries!.map((e) => JSON.parse(e.MessageBody!).transactionId));
    throw new Error('crash');
  };
  await expect(publishBatch(walletPool, { url: queue.url, sqs: { send } as never }, app.log)).rejects.toThrow('crash');
  await publishAll();

  const received = (await receivedAll()).map((e) => e.transactionId);
  expect(sentBeforeCrash.length).toBeGreaterThan(0);
  for (const id of sentBeforeCrash) expect(received.filter((r) => r === id)).toHaveLength(2);
});

it('bets work while the queue is down, and their events are sent later', async () => {
  const playerId = await newFundedPlayer(1000);
  const down: Queue = { url: 'http://127.0.0.1:1/q', sqs: new SQSClient({ maxAttempts: 1 }) };
  await expect(publishBatch(walletPool, down, app.log)).rejects.toThrow();
  expect((await post('/debit', moneyBody(playerId, 100))).statusCode).toBe(200);
  expect(await unsent(playerId)).toBe(2);

  await publishAll();
  expect(await receivedFor(playerId)).toHaveLength(2);
});

it('marks only the events that SQS accepted', async () => {
  const playerId = await newFundedPlayer(1000);
  const refuseAll = { send: async () => ({ Successful: [], Failed: [{ Id: '1', Code: 'busy', SenderFault: false }] }) };
  expect(await publishBatch(walletPool, { url: queue.url, sqs: refuseAll as never }, app.log)).toBe(false);
  expect(await unsent(playerId)).toBe(1);
});

it('reports how long the oldest event has been waiting', async () => {
  const playerId = await newFundedPlayer(1000);
  const client = await walletPool.connect();
  const report = async () => {
    const info = vi.fn();
    await reportUnsentEvents(client, { info });
    expect(info).toHaveBeenCalledWith({ oldestSeconds: expect.any(Number) }, 'unsent events');
    return info.mock.calls[0]![0].oldestSeconds as number;
  };
  try {
    await client.query('BEGIN'); // undone below, so other tests never see the old entry
    // Entries can't be changed, so add one that is already old. ID -1: older than those of other tests.
    await client.query(
      `INSERT INTO ledger_entries (id, player_id, transaction_id, type, amount, currency, balance_after, created_at)
       VALUES (-1, $1, $2, 'deposit', 1, 'EUR', 1001, now() - interval '5 minutes')`,
      [playerId, newId('old')],
    );
    await client.query('INSERT INTO outbox (entry_id) VALUES (-1)');
    expect(await report()).toBe(300);

    await client.query('UPDATE outbox SET sent_at = now() WHERE entry_id = -1');
    expect(await report()).toBeLessThan(60); // at most what other tests have just added
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

it('reports 0 when nothing is waiting', async () => {
  const info = vi.fn();
  const client = await walletPool.connect();
  try {
    await client.query('BEGIN');
    // Empty, and hides the real one, which other tests fill at the same time.
    await client.query('CREATE TEMP TABLE outbox (entry_id bigint, sent_at timestamptz) ON COMMIT DROP');
    await reportUnsentEvents(client, { info });
    expect(info).toHaveBeenCalledWith({ oldestSeconds: 0 }, 'unsent events');
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
