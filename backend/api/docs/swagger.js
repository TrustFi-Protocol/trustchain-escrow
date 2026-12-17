/**
 * Swagger UI setup for the Stellar Trust Escrow API.
 *
 * Mounts:
 *   GET /api/docs       — Swagger UI (interactive)
 *   GET /api/docs/json  — Raw OpenAPI JSON spec
 *
 * Webhook delivery SLA
 * --------------------
 * Expected webhook delivery latency, retry backoff, circuit breaker
 * behavior, and status inspection are documented below and surfaced in the
 * OpenAPI spec via the `x-webhook-sla` extension so consumers can discover
 * the delivery guarantees programmatically.
 *
 * Delivery states
 *   - normal:   endpoint healthy; deliveries complete within the normal SLA.
 *   - degraded: elevated latency or intermittent failures; retries with
 *               exponential backoff are in progress.
 *   - paused:   circuit breaker is open; deliveries are queued and no new
 *               attempts are made until the breaker transitions to half-open.
 *
 * Latency SLA (normal state)
 *   - p50: < 1s from event emission to first delivery attempt.
 *   - p95: < 5s from event emission to first delivery attempt.
 *   - p99: < 15s from event emission to first delivery attempt.
 *   - Successful delivery (2xx response) is expected within 30s of emission.
 *
 * Retry backoff
 *   Failed deliveries (non-2xx or timeout) are retried with exponential
 *   backoff and jitter. The default schedule is:
 *     attempt 1: immediate
 *     attempt 2: ~5s
 *     attempt 3: ~30s
 *     attempt 4: ~2m
 *     attempt 5: ~10m
 *     attempt 6: ~1h (final attempt)
 *   A delivery is marked `failed` after the final attempt is exhausted.
 *
 * Circuit breaker
 *   - closed:    normal operation; deliveries are attempted immediately.
 *   - open:      after repeated failures the breaker opens and deliveries are
 *                paused (queued) for a cooldown window (~60s).
 *   - half-open: after the cooldown, a single probe delivery is attempted.
 *                Success closes the breaker; failure re-opens it.
 *
 * Status inspection
 *   Delivery status can be inspected per webhook via the webhook status
 *   endpoints (see the Webhooks tag in the OpenAPI spec). Each delivery
 *   reports its state (`pending`, `delivered`, `retrying`, `failed`),
 *   attempt count, last response status, and next scheduled retry time.
 *
 * Multi-asset retry, timeout, and reconciliation
 * ----------------------------------------------
 * User-scoped operations (e.g. multi-asset balance/settlement views) may be
 * retried while an operation is in flight. The externally visible contract is
 * documented in the OpenAPI spec via the `x-multi-asset-retry` extension.
 *
 * Operation context
 *   Every log line and error payload emitted for a multi-asset operation
 *   carries the same correlation context so a single operation can be traced
 *   end to end:
 *     - asset        (asset code / issuer pair)
 *     - fee          (fee identifier or fee amount context)
 *     - tenant       (tenant identifier)
 *     - settlement   (settlement / operation identifier)
 *     - operationId  (idempotency key for the in-flight operation)
 *   These identifiers are never split across separate log entries or error
 *   responses; a dependency failure returns them together with the error.
 *
 * Retry and timeout
 *   - An in-flight operation is keyed by `operationId`; concurrent retries
 *     with the same key are coalesced onto the in-flight attempt rather than
 *     starting a duplicate settlement.
 *   - Dependency calls use a bounded timeout (default 10s). A timeout is
 *     treated as a retryable dependency failure.
 *   - Retries use exponential backoff with jitter, up to 3 attempts, and are
 *     only performed for idempotent/retryable failures. Non-retryable
 *     validation errors fail fast without retry.
 *
 * Reconciliation
 *   - If a retry is exhausted or the outcome is ambiguous (e.g. timeout after
 *     the dependency may have committed), the operation is marked
 *     `reconciliation_required` instead of being silently dropped.
 *   - Reconciliation re-reads the authoritative settlement state using the
 *     same `operationId` and context identifiers, then resolves the operation
 *     to `succeeded` or `failed`. No partial data is discarded.
 *
 * Cache invalidation
 *   - Cached user/asset views are invalidated on any terminal transition of
 *     an operation (`succeeded`, `failed`, `reconciliation_required`).
 *   - Invalidation is scoped by tenant + user + asset so unrelated tenants
 *     and assets are unaffected.
 *   - In-flight retries do not invalidate the cache; only terminal state
 *     changes do, preventing cache thrash during backoff.
 *   - A reconciliation that resolves an ambiguous operation invalidates the
 *     same scoped entries as a normal terminal transition.
 */

import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';
import { swaggerOptions } from './swaggerConfig.js';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Resolve api glob relative to the backend root (two levels up from this file)
const backendRoot = path.resolve(__dirname, '..', '..');

const resolvedOptions = {
  ...swaggerOptions,
  apis: [
    path.join(backendRoot, 'api', 'routes', '*.js'),
    path.join(backendRoot, 'api', 'docs', 'paths', '*.js'),
  ],
};

const swaggerSpec = swaggerJsdoc(resolvedOptions);

// Document the webhook delivery SLA in the generated OpenAPI spec so it is
// discoverable alongside the webhook endpoints.
swaggerSpec.info = swaggerSpec.info || {};
swaggerSpec.info['x-webhook-sla'] = {
  latency: {
    normal: {
      p50: '1s',
      p95: '5s',
      p99: '15s',
      successfulDelivery: '30s',
    },
    degraded: 'Elevated latency or intermittent failures; retries in progress.',
    paused: 'Circuit breaker open; deliveries queued until half-open probe.',
  },
  retryBackoff: {
    strategy: 'exponential-with-jitter',
    schedule: ['immediate', '5s', '30s', '2m', '10m', '1h'],
    maxAttempts: 6,
  },
  circuitBreaker: {
    states: ['closed', 'open', 'half-open'],
    openAfterFailures: 5,
    cooldown: '60s',
    halfOpenProbe: 'single delivery attempt',
  },
  statusInspection: {
    states: ['pending', 'delivered', 'retrying', 'failed'],
    fields: ['state', 'attempts', 'lastResponseStatus', 'nextRetryAt'],
  },
};

// Document the multi-asset retry, timeout, reconciliation, and cache
// invalidation semantics so consumers can discover them programmatically.
swaggerSpec.info['x-multi-asset-retry'] = {
  operationContext: {
    identifiers: ['asset', 'fee', 'tenant', 'settlement', 'operationId'],
    carriedIn: ['logs', 'errors'],
    note: 'Identifiers are always emitted together; dependency failures return them with the error.',
  },
  retry: {
    strategy: 'exponential-with-jitter',
    maxAttempts: 3,
    coalesceBy: 'operationId',
    retryableFailures: ['timeout', 'dependency_unavailable', 'transient_error'],
    nonRetryableFailures: ['validation_error', 'insufficient_funds'],
  },
  timeout: {
    dependencyTimeout: '10s',
    onTimeout: 'retryable_dependency_failure',
  },
  reconciliation: {
    trigger: ['retries_exhausted', 'ambiguous_outcome'],
    state: 'reconciliation_required',
    resolution: ['succeeded', 'failed'],
    keyedBy: 'operationId',
    note: 'Authoritative settlement state is re-read; no partial data is discarded.',
  },
  cacheInvalidation: {
    onStates: ['succeeded', 'failed', 'reconciliation_required'],
    scope: ['tenant', 'user', 'asset'],
    invalidateOnRetry: false,
    invalidateOnReconciliation: true,
  },
};

/**
 * Attach Swagger UI and JSON spec endpoints to an Express app.
 * @param {import('express').Application} app
 */
export function setupSwagger(app) {
  // Serve raw OpenAPI JSON spec
  app.get('/api/docs/json', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(swaggerSpec);
  });

  // Serve interactive Swagger UI
  app.use(
    '/api/docs',
    swaggerUi.serve,
    swaggerUi.setup(swaggerSpec, {
      customSiteTitle: 'Stellar Trust Escrow API Docs',
      customCss: '.swagger-ui .topbar { background-color: #1a1a2e; }',
      swaggerOptions: {
        persistAuthorization: true,
        displayRequestDuration: true,
        filter: true,
        tryItOutEnabled: true,
      },
    }),
  );

  console.log('[Swagger] API docs available at /api/docs');
}

export { swaggerSpec };
