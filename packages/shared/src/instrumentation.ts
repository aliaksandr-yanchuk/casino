// Start with `node --import @casino/shared/instrumentation src/server.ts`: it must run before the
// app imports http, pg or pino, or there is nothing left to patch.
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { register } from 'import-in-the-middle/register-hooks.mjs';

// ESM imports bypass require(), which is how the instrumentations patch libraries; this loader
// hook lets them patch ESM imports too. Synchronous module.registerHooks() flavour: the older
// module.register() is deprecated in Node 26. Same import-in-the-middle version as
// @opentelemetry/instrumentation uses, so both share one instance.
register();

// Exporter settings come from the standard env vars (OTEL_SERVICE_NAME,
// OTEL_EXPORTER_OTLP_ENDPOINT, ...). Jaeger takes traces only, so don't send metrics or logs.
process.env.OTEL_METRICS_EXPORTER ??= 'none';
process.env.OTEL_LOGS_EXPORTER ??= 'none';

const sdk = new NodeSDK({
  instrumentations: [
    getNodeAutoInstrumentations({
      // Noise: one span per file read / DNS lookup / socket.
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      '@opentelemetry/instrumentation-net': { enabled: false },
      // No traces for work outside a request, e.g. polling for stuck rounds or for new events.
      '@opentelemetry/instrumentation-pg': { requireParentSpan: true },
      '@opentelemetry/instrumentation-http': { requireParentforOutgoingSpans: true },
      '@opentelemetry/instrumentation-aws-sdk': { enabled: false },
    }),
  ],
});
sdk.start();

// Flushes spans still buffered in memory; call it on shutdown or the last second is lost.
export function shutdownTracing(): Promise<void> {
  return sdk.shutdown();
}
