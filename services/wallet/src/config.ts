import { z } from 'zod';

const rate = z.coerce.number().min(0).max(1).default(0);

export const config = z
  .object({
    PORT: z.coerce.number().int().default(3001),
    DATABASE_URL: z.string().default('postgres://wallet:wallet@localhost:5432/wallet'),
    LOG_LEVEL: z.string().default('info'),
    FAULT_ERROR_RATE: rate,
    FAULT_DELAY_MS: z.coerce.number().int().min(0).default(0),
    FAULT_LOST_RESPONSE_RATE: rate,
  })
  .parse(process.env);
