import pg from 'pg';
import { buildApp } from './app.ts';
import { config } from './config.ts';
import { migrate } from './migrate.ts';

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const app = buildApp(pool, config.LOG_LEVEL);

const applied = await migrate(pool);
app.log.info({ applied }, 'migrations done');

// Docker sends SIGTERM on stop: finish in-flight requests, then close the pool.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
