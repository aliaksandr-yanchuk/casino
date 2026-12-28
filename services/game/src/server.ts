import pg from 'pg';
import { dbLimits, migrate } from '@casino/shared';
import { shutdownTracing } from '@casino/shared/instrumentation';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { startOpenRoundsReport, startRecovery } from './recovery.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL, ...dbLimits });
const wallet = { url: config.WALLET_URL, timeoutMs: config.WALLET_TIMEOUT_MS, retryBaseMs: 100 };
const app = buildApp(pool, config.LOG_LEVEL, wallet);

// Its own pool, without time limits: a migration may take long, or wait for another service's.
const migrationPool = new pg.Pool({ connectionString: config.DATABASE_URL });
const applied = await migrate(migrationPool, new URL('../migrations/', import.meta.url), 'game_migrations');
await migrationPool.end();
app.log.info({ applied }, 'migrations done');
const stopRecovery = startRecovery({ pool, wallet }, app.log);
const stopReport = startOpenRoundsReport(pool, app.log);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    await Promise.all([stopRecovery(), stopReport()]);
    await pool.end();
    await shutdownTracing(); // flush buffered spans before exiting
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
