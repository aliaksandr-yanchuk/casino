import Fastify from 'fastify';
import type pg from 'pg';

export function buildApp(pool: pg.Pool, logLevel = 'info') {
  const app = Fastify({ logger: { level: logLevel } });

  app.get('/health', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok', db: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'health check: database unreachable');
      return reply.code(503).send({ status: 'error', db: 'unreachable' });
    }
  });

  return app;
}
