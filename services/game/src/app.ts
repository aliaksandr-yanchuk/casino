import Fastify from 'fastify';

export function buildApp(logLevel = 'info') {
  const app = Fastify({ logger: { level: logLevel } });

  app.get('/health', async () => ({ status: 'ok' }));

  return app;
}
