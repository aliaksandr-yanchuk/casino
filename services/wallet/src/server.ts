import pg from 'pg';
import { migrate } from '@casino/shared';
import { shutdownTracing } from '@casino/shared/instrumentation';
import { buildApp } from './app.ts';
import { config } from './config.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const faults = {
  errorRate: config.FAULT_ERROR_RATE,
  delayMs: config.FAULT_DELAY_MS,
  lostResponseRate: config.FAULT_LOST_RESPONSE_RATE,
  random: Math.random,
};
const app = buildApp(pool, config.LOG_LEVEL, faults);
app.log.info({ faults }, 'fault injection settings');

const applied = await migrate(pool, new URL('../migrations/', import.meta.url), 'schema_migrations');
app.log.info({ applied }, 'migrations done');

// Docker sends SIGTERM on stop: finish in-flight requests, then close the pool.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
    await shutdownTracing(); // flush buffered spans before exiting
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
