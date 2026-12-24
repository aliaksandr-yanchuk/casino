import Fastify from 'fastify';
import type pg from 'pg';
import { z, ZodError } from 'zod';
import {
  CreditRequest,
  DebitRequest,
  DepositRequest,
  PlayerParams,
  RollbackRequest,
  type ErrorResponse,
} from '@casino/shared';
import { noFaults, registerFaults, type Faults } from './faults.ts';
import { registerRequestContext } from './request-context.ts';
import { credit, debit, deposit, getBalance, rollback, WalletError } from './ledger.ts';

export function buildApp(pool: pg.Pool, logLevel = 'info', faults: Faults = noFaults) {
  const app = Fastify({ logger: { level: logLevel } });
  // Without 'error' listeners, a lost database connection would crash the process. The one on each
  // client also covers connections in use; the pool drops broken ones and opens new ones.
  pool.on('connect', (client) => client.on('error', (err) => app.log.warn({ err }, 'database connection lost')));
  pool.on('error', () => {}); // the same error again, for idle connections: already logged above
  registerRequestContext(app); // before the fault hooks, so their log lines carry the IDs
  registerFaults(app, faults);

  app.get('/health', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok', db: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'health check: database unreachable');
      return reply.code(503).send({ status: 'error', db: 'unreachable' });
    }
  });

  app.get('/players/:playerId/balance', async (req) => {
    const { playerId } = PlayerParams.parse(req.params);
    return getBalance(pool, playerId);
  });

  // Test setup only: real money would enter through a payments service.
  app.post('/players/:playerId/deposit', async (req) => {
    const { playerId } = PlayerParams.parse(req.params);
    return deposit(pool, playerId, DepositRequest.parse(req.body));
  });

  app.post('/debit', async (req) => debit(pool, DebitRequest.parse(req.body)));

  app.post('/credit', async (req) => credit(pool, CreditRequest.parse(req.body)));

  app.post('/rollback', async (req) => rollback(pool, RollbackRequest.parse(req.body)));

  app.setErrorHandler((err, req, reply) => {
    const send = (status: number, error: ErrorResponse['error']) => reply.code(status).send({ error });

    if (err instanceof ZodError) {
      return send(400, { code: 'VALIDATION_ERROR', message: z.prettifyError(err) });
    }
    if (err instanceof WalletError) {
      return send(err.statusCode, { code: err.code, message: err.message });
    }
    // Fastify's own client errors, e.g. malformed JSON or a wrong Content-Type.
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return send(status, { code: 'BAD_REQUEST', message: (err as Error).message });
    }
    req.log.error({ err }, 'unhandled error');
    return send(500, { code: 'INTERNAL', message: 'Internal error' });
  });

  return app;
}
