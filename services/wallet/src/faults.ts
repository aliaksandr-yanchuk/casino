import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';

export interface Faults {
  errorRate: number; // 0..1: answer 500 before doing anything
  delayMs: number; // wait a random 0..delayMs before processing
  lostResponseRate: number; // 0..1: commit, then drop the connection instead of answering
  random: () => number; // replaceable so tests can choose exactly which request fails
}

export const noFaults: Faults = { errorRate: 0, delayMs: 0, lostResponseRate: 0, random: Math.random };

// Only the calls a game server makes. Deposits and /health stay reliable.
const FAULTY_ROUTES = new Set(['/debit', '/credit', '/rollback']);

export function registerFaults(app: FastifyInstance, faults: Faults): void {
  app.addHook('onRequest', async (req, reply) => {
    if (!FAULTY_ROUTES.has(req.routeOptions.url ?? '')) return;
    if (faults.errorRate > 0 && faults.random() < faults.errorRate) {
      req.log.warn('fault: injected 500');
      return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Injected fault' } });
    }
    if (faults.delayMs > 0) {
      // The request is still processed after the delay, even if the caller already gave up.
      await sleep(Math.round(faults.random() * faults.delayMs));
    }
  });

  // onSend runs after the handler, so the DB transaction has already committed.
  app.addHook('onSend', async (req, reply, payload) => {
    if (
      FAULTY_ROUTES.has(req.routeOptions.url ?? '') &&
      reply.statusCode === 200 &&
      faults.lostResponseRate > 0 &&
      faults.random() < faults.lostResponseRate
    ) {
      req.log.warn('fault: dropping the response after commit');
      req.raw.socket.destroy();
    }
    return payload;
  });
}
