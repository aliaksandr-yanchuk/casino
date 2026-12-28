import pg from 'pg';
import { pino } from 'pino';
import { z } from 'zod';
import { prepareDatabase } from './prepare.ts';

// Runs once before the services start, then ends. The only program with the owner's login.
const password = z.string().min(1); // no defaults: a forgotten one must not become a guessable one
const config = z
  .object({
    DATABASE_URL: z.string(),
    WALLET_APP_PASSWORD: password,
    GAME_APP_PASSWORD: password,
    REPORTING_APP_PASSWORD: password,
  })
  .parse(process.env);

const pool = new pg.Pool({ connectionString: config.DATABASE_URL });
const applied = await prepareDatabase(pool, {
  wallet_app: config.WALLET_APP_PASSWORD,
  game_app: config.GAME_APP_PASSWORD,
  reporting_app: config.REPORTING_APP_PASSWORD,
});
await pool.end();
pino().info({ applied }, 'database is ready');
