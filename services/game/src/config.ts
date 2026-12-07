import { z } from 'zod';

export const config = z
  .object({
    PORT: z.coerce.number().int().default(3002),
    LOG_LEVEL: z.string().default('info'),
  })
  .parse(process.env);
