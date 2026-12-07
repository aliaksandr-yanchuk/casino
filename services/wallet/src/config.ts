import { z } from 'zod';

export const config = z
  .object({
    PORT: z.coerce.number().int().default(3001),
    DATABASE_URL: z.string().default('postgres://wallet:wallet@localhost:5432/wallet'),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);
