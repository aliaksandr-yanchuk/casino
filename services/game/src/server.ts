import { buildApp } from './app.ts';
import { config } from './config.ts';

const app = buildApp(config.LOG_LEVEL);

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
