import { z } from 'zod';

export const config = z
  .object({
    DATABASE_URL: z.string().default('postgres://reporting_app:reporting_app@localhost:5432/wallet'),
    QUEUE_URL: z.url().default('http://localhost:9324/000000000000/wallet-events'),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);
