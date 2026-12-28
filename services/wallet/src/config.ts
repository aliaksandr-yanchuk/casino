import { z } from 'zod';

const rate = z.coerce.number().min(0).max(1).default(0);

export const config = z
  .object({
    PORT: z.coerce.number().int().default(3001),
    DATABASE_URL: z.string().default('postgres://wallet_app:wallet_app@localhost:5432/wallet'),
    QUEUE_URL: z.url().default('http://localhost:9324/000000000000/wallet-events'),
    LOG_LEVEL: z.string().default('info'),
    FAULT_ERROR_RATE: rate,
    FAULT_DELAY_MS: z.coerce.number().int().min(0).default(0),
    FAULT_LOST_RESPONSE_RATE: rate,
  })
  .parse(process.env);
