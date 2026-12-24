import { setTimeout as sleep } from 'node:timers/promises';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { FastifyBaseLogger } from 'fastify';
import {
  ErrorResponse,
  OperationResponse,
  type CreditRequest,
  type DebitRequest,
  type RollbackRequest,
} from '@casino/shared';

export interface WalletOptions {
  url: string;
  timeoutMs: number; // per attempt
  retryBaseMs: number; // first backoff; doubles each retry, capped at 20× this
}

export type CallResult =
  | { kind: 'ok'; body: OperationResponse }
  // A definite "no" (4xx): the wallet looked at the request and booked nothing.
  | { kind: 'rejected'; status: number; error: ErrorResponse['error'] }
  // Timeout, dropped connection or 5xx: the wallet may or may not have booked it.
  | { kind: 'unknown'; reason: string };

export async function callWallet(opts: WalletOptions, path: string, body: object): Promise<CallResult> {
  try {
    const res = await fetch(`${opts.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (res.status >= 500) return { kind: 'unknown', reason: `HTTP ${res.status}` };
    const json = await res.json();
    if (res.ok) return { kind: 'ok', body: OperationResponse.parse(json) };
    return { kind: 'rejected', status: res.status, error: ErrorResponse.parse(json).error };
  } catch (err) {
    const e = err as Error;
    return { kind: 'unknown', reason: e.name === 'TimeoutError' ? 'timeout' : `${e.message} (${String(e.cause ?? '')})` };
  }
}

// Retries while the outcome is unknown, always with the same body (so the same transactionId):
// the wallet then either books it once or replays the first result. Stops at a definite answer.
export async function callWithRetries(
  opts: WalletOptions,
  log: FastifyBaseLogger,
  path: string,
  body: DebitRequest | CreditRequest | RollbackRequest,
  maxAttempts: number,
): Promise<CallResult> {
  // One span per wallet operation (e.g. "wallet.debit"); each attempt's HTTP call is a child of it.
  const attributes = { 'casino.transaction_id': body.transactionId };
  return tracer.startActiveSpan(`wallet${path.replace('/', '.')}`, { attributes }, async (span) => {
    try {
      for (let attempt = 1; ; attempt++) {
        const startedAt = performance.now();
        const result = await callWallet(opts, path, body);
        // scripts/load.ts computes success rate and latency from these lines.
        log.info(
          { path, transactionId: body.transactionId, attempt, outcome: result.kind, durationMs: Math.round(performance.now() - startedAt) },
          'wallet call',
        );
        if (result.kind !== 'unknown' || attempt >= maxAttempts) {
          span.setAttributes({ 'casino.attempts': attempt, 'casino.outcome': result.kind });
          if (result.kind !== 'ok') span.setStatus({ code: SpanStatusCode.ERROR, message: result.kind });
          return result;
        }
        const delay = Math.min(opts.retryBaseMs * 2 ** (attempt - 1), opts.retryBaseMs * 20);
        log.warn(
          { path, transactionId: body.transactionId, attempt, reason: result.reason, retryInMs: delay },
          'wallet call failed, retrying',
        );
        await sleep(delay);
      }
    } finally {
      span.end();
    }
  });
}

const tracer = trace.getTracer('game');
