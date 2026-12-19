import { shutdownTracing } from '@casino/shared/instrumentation';
import { buildApp } from './app.ts';
import { config } from './config.ts';

const app = buildApp(config.LOG_LEVEL, {
  url: config.WALLET_URL,
  timeoutMs: config.WALLET_TIMEOUT_MS,
  retryBaseMs: 100,
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    await shutdownTracing(); // flush buffered spans before exiting
    process.exit(0);
  });
}

await app.listen({ port: config.PORT, host: '0.0.0.0' });
