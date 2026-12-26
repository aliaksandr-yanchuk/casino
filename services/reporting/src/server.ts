import { SQSClient } from '@aws-sdk/client-sqs';
import pg from 'pg';
import { pino } from 'pino';
import { dbLimits, migrate, startLoop, surviveLostConnections } from '@casino/shared';
import { shutdownTracing } from '@casino/shared/instrumentation';
import { config } from './config.ts';
import { consumeBatch } from './consumer.ts';

const log = pino({ level: config.LOG_LEVEL });
const pool = new pg.Pool({ connectionString: config.DATABASE_URL, ...dbLimits });
surviveLostConnections(pool, log);

// Its own pool, without time limits: a migration may take long, or wait for another service's.
const migrationPool = new pg.Pool({ connectionString: config.DATABASE_URL });
const applied = await migrate(migrationPool, new URL('../migrations/', import.meta.url), 'reporting_migrations');
await migrationPool.end();
log.info({ applied }, 'migrations done');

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
