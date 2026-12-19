import { trace } from '@opentelemetry/api';
import type { FastifyInstance } from 'fastify';

// Tags each request's span and log lines with the IDs from its body, so one round can be found
// in Jaeger (casino.round_id) and in the logs (roundId), next to the trace_id pino adds.
export function registerRequestContext(app: FastifyInstance): void {
  // Without a Fastify instrumentation the HTTP span is only called "POST"; name it after the route.
  app.addHook('onRequest', async (req) => {
    trace.getActiveSpan()?.updateName(`${req.method} ${req.routeOptions.url ?? req.url}`);
  });
  app.addHook('preHandler', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const params = (req.params ?? {}) as Record<string, unknown>;
    const ids = {
      roundId: str(body.roundId),
      transactionId: str(body.transactionId),
      playerId: str(body.playerId) ?? str(params.playerId),
    };
    if (!ids.roundId && !ids.transactionId && !ids.playerId) return;

    trace.getActiveSpan()?.setAttributes({
      ...(ids.roundId && { 'casino.round_id': ids.roundId }),
      ...(ids.transactionId && { 'casino.transaction_id': ids.transactionId }),
      ...(ids.playerId && { 'casino.player_id': ids.playerId }),
    });
    // reply.log writes Fastify's "request completed" line, so it gets the IDs too.
    req.log = req.log.child(ids);
    reply.log = req.log;
  });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
