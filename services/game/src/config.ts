import { z } from 'zod';

export const config = z
  .object({
    PORT: z.coerce.number().int().default(3002),
    DATABASE_URL: z.string().default('postgres://game_app:game_app@localhost:5432/wallet'),
    WALLET_URL: z.url().default('http://localhost:3001'),
    WALLET_TIMEOUT_MS: z.coerce.number().int().positive().default(1000),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);
