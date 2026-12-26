import { trace } from '@opentelemetry/api';
import Fastify from 'fastify';
import type pg from 'pg';
import { z, ZodError } from 'zod';
import { surviveLostConnections } from '@casino/shared';
import { playRound, RequestConflictError, RoundRequest } from './rounds.ts';
import type { WalletOptions } from './wallet-client.ts';

export function buildApp(pool: pg.Pool, logLevel: string, wallet: WalletOptions) {
  const app = Fastify({ logger: { level: logLevel } });
  surviveLostConnections(pool, app.log);
  // Without a Fastify instrumentation the HTTP span is only called "POST"; name it after the route.
  app.addHook('onRequest', async (req) => {
    trace.getActiveSpan()?.updateName(`${req.method} ${req.routeOptions.url ?? req.url}`);
  });

  // Alive. Doesn't check the database: restarting the game server would not repair it.
  app.get('/health', async () => ({ status: 'ok' }));

  // Able to play rounds. For scripts and alarms, not for deciding whether to restart.
  app.get('/ready', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok', db: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'not ready: database unreachable');
      return reply.code(503).send({ status: 'error', db: 'unreachable' });
    }
  });

  app.post('/rounds', async (req, reply) => {
    const result = await playRound({ pool, wallet }, req.log, RoundRequest.parse(req.body));
    return reply.code(result.status === 'pending' ? 202 : 200).send(result);
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: z.prettifyError(err) } });
    }
    if (err instanceof RequestConflictError) {
      return reply.code(409).send({ error: { code: 'IDEMPOTENCY_CONFLICT', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  return app;
}
