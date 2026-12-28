import { SQSClient } from '@aws-sdk/client-sqs';
import pg from 'pg';
import { pino } from 'pino';
import { dbLimits, startLoop, surviveLostConnections } from '@casino/shared';
import { shutdownTracing } from '@casino/shared/instrumentation';
import { config } from './config.ts';
import { consumeBatch } from './consumer.ts';

const log = pino({ level: config.LOG_LEVEL });
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, ...dbLimits });
surviveLostConnections(pool, log);

const queue = { sqs: new SQSClient({ maxAttempts: 1 }), url: config.QUEUE_URL }; // the loop is the retry
const stopConsumer = startLoop('receiving events', 1000, log, () => consumeBatch(pool, queue, log));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await stopConsumer();
    await pool.end();
    await shutdownTracing();
    process.exit(0);
  });
}
