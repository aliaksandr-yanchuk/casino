import { randomUUID } from 'node:crypto';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import pg from 'pg';
import { pino } from 'pino';
import { afterAll, afterEach, expect, it } from 'vitest';
import type { WalletEvent } from '@casino/shared';
import { config } from './config.ts';
import { consumeBatch, countEvent } from './consumer.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const sqs = new SQSClient({ endpoint: 'http://localhost:9324' });
const log = pino({ level: 'silent' });
const urls: string[] = [];
afterEach(async () => {
  for (const url of urls.splice(0)) await sqs.send(new DeleteQueueCommand({ QueueUrl: url }));
});
afterAll(() => pool.end());

// Messages come back at once (visibility 0), and move to the dead-letter queue after 2 attempts.
async function newQueue() {
  const name = `test-${randomUUID()}`;
  const create = async (QueueName: string, Attributes = {}) => {
    const url = (await sqs.send(new CreateQueueCommand({ QueueName, Attributes }))).QueueUrl!;
    urls.push(url);
    return url;
  };
  const dead = await create(`${name}-dead`);
  const url = await create(name, {
    VisibilityTimeout: '0',
    RedrivePolicy: JSON.stringify({ deadLetterTargetArn: `arn:aws:sqs:local:000000000000:${name}-dead`, maxReceiveCount: '2' }),
  });
  const send = (body: string) => sqs.send(new SendMessageCommand({ QueueUrl: url, MessageBody: body }));
  return { url, dead, send, consume: (from = pool) => consumeBatch(from, { sqs, url }, log, 0) };
}

async function waiting(url: string) {
  const { Attributes } = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['ApproximateNumberOfMessages'] }),
  );
  return Number(Attributes!.ApproximateNumberOfMessages);
}

function eventsOf(playerId: string): WalletEvent[] {
  const event = (type: WalletEvent['type'], amount: number): WalletEvent => ({
    transactionId: randomUUID(), playerId, roundId: 'r', type, amount, currency: 'EUR', createdAt: new Date().toISOString(),
  });
  return [event('deposit', 1000), event('debit', -100), event('credit', 200), event('debit', -50), event('rollback', 50), event('rollback', 0)];
}

async function totals(playerId: string) {
  const { rows } = await pool.query(
    'SELECT deposits::int, bets::int, refunds::int, wins::int FROM reporting.player_totals WHERE player_id = $1',
    [playerId],
  );
  return rows[0];
}
const expected = { deposits: 1000, bets: 150, refunds: 50, wins: 200 };

it('counts each event once, in any order and with duplicates at the same moment', async () => {
  const playerId = randomUUID();
  const events = eventsOf(playerId).reverse();
  const counted = await Promise.all([...events, ...events, ...events].map((e) => countEvent(pool, e)));
  expect(counted.filter(Boolean)).toHaveLength(events.length);
  expect(await totals(playerId)).toEqual(expected);
});

it('handles messages from the queue and deletes them, duplicates included', async () => {
  const queue = await newQueue();
  const playerId = randomUUID();
  for (const event of eventsOf(playerId)) {
    await queue.send(JSON.stringify(event));
    await queue.send(JSON.stringify(event));
  }
  while ((await waiting(queue.url)) > 0) await queue.consume();
  expect(await totals(playerId)).toEqual(expected);
  expect(await waiting(queue.dead)).toBe(0);
});

it('moves a message it cannot read to the dead-letter queue, and handles the others', async () => {
  const queue = await newQueue();
  const playerId = randomUUID();
  await queue.send('not an event');
  for (const event of eventsOf(playerId)) await queue.send(JSON.stringify(event));
  for (let i = 0; i < 5; i++) await queue.consume();
  expect(await totals(playerId)).toEqual(expected);
  expect({ left: await waiting(queue.url), dead: await waiting(queue.dead) }).toEqual({ left: 0, dead: 1 });
});

it('takes no messages while its database is down, however long that lasts', async () => {
  const queue = await newQueue();
  const playerId = randomUUID();
  await queue.send(JSON.stringify(eventsOf(playerId)[0]));
  const down = new pg.Pool({ connectionString: 'postgres://x:x@localhost:1/x' });
  for (let i = 0; i < 5; i++) await expect(queue.consume(down)).rejects.toThrow(); // more than the 2 allowed attempts
  await down.end();
  await queue.consume();
  expect(await totals(playerId)).toMatchObject({ deposits: 1000 });
  expect(await waiting(queue.dead)).toBe(0);
});
