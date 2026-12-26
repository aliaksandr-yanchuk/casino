import pg from 'pg';
import { migrate } from '@casino/shared';
import { shutdownTracing } from '@casino/shared/instrumentation';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { startRecovery } from './recovery.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const wallet = { url: config.WALLET_URL, timeoutMs: config.WALLET_TIMEOUT_MS, retryBaseMs: 100 };
const app = buildApp(pool, config.LOG_LEVEL, wallet);

const applied = await migrate(pool, new URL('../migrations/', import.meta.url), 'game_migrations');
app.log.info({ applied }, 'migrations done');
const stopRecovery = startRecovery({ pool, wallet }, app.log);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    await stopRecovery();
    await pool.end();
    await shutdownTracing(); // flush buffered spans before exiting
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
