const swaggerJsdoc = require('swagger-jsdoc');

/**
 * TrustFi asset routing invariant
 *
 * Every TrustFi multi-asset operation (asset routing, fee lookup, tenant
 * resolution, settlement) must carry its identifiers together. Request
 * validation and failure telemetry below enforce that invariant so that
 * asset, fee, tenant, and settlement context are never logged or returned
 * in isolation.
 *
 * Bounded dependency behavior for in-flight lookups:
 * - timeout: each dependency lookup is bounded to 2000ms.
 * - retry: up to 2 retries with exponential backoff (100ms, 200ms).
 * - reconciliation: if all attempts fail, the operation is marked
 *   `reconciliation_required` and the identifiers are logged together so the
 *   settlement can be reconciled without silent data loss.
 */
const TRUSTFI_LOOKUP_TIMEOUT_MS = 2000;
const TRUSTFI_LOOKUP_MAX_RETRIES = 2;
const TRUSTFI_LOOKUP_BACKOFF_MS = 100;

const TRUSTFI_IDENTIFIER_KEYS = ['asset', 'fee', 'tenant', 'settlement'];

function buildErrorEnvelope(code, message, context) {
  return {
    error: {
      code,
      message,
      context: context || {},
    },
  };
}

function validateTrustFiRequest(input) {
  if (!input || typeof input !== 'object') {
    return {
      valid: false,
      error: buildErrorEnvelope(
        'INVALID_TRUSTFI_REQUEST',
        'TrustFi request payload must be an object containing asset, fee, tenant, and settlement identifiers.'
      ),
    };
  }

  const missing = TRUSTFI_IDENTIFIER_KEYS.filter((key) => {
    const value = input[key];
    return value === undefined || value === null || value === '';
  });

  if (missing.length > 0) {
    return {
      valid: false,
      error: buildErrorEnvelope(
        'INVALID_TRUSTFI_REQUEST',
        `Missing required TrustFi identifiers: ${missing.join(', ')}.`,
        { missing }
      ),
    };
  }

  return { valid: true, context: extractTrustFiContext(input) };
}

function extractTrustFiContext(input) {
  const context = {};
  TRUSTFI_IDENTIFIER_KEYS.forEach((key) => {
    context[key] = input && input[key] !== undefined ? input[key] : null;
  });
  return context;
}

function emitTrustFiFailureTelemetry(stage, error, context) {
  const payload = {
    event: 'trustfi_operation_failure',
    stage,
    asset: context.asset,
    fee: context.fee,
    tenant: context.tenant,
    settlement: context.settlement,
    error: error && error.message ? error.message : String(error),
  };
  // Structured telemetry always carries asset, fee, tenant, and settlement together.
  if (typeof console !== 'undefined' && typeof console.error === 'function') {
    console.error(JSON.stringify(payload));
  }
  return payload;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withBoundedLookup(lookupFn, context) {
  let lastError;
  for (let attempt = 0; attempt <= TRUSTFI_LOOKUP_MAX_RETRIES; attempt += 1) {
    try {
      const result = await Promise.race([
        Promise.resolve().then(lookupFn),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`TrustFi dependency lookup timed out after ${TRUSTFI_LOOKUP_TIMEOUT_MS}ms`)),
            TRUSTFI_LOOKUP_TIMEOUT_MS
          )
        ),
      ]);
      return { ok: true, result };
    } catch (err) {
      lastError = err;
      if (attempt < TRUSTFI_LOOKUP_MAX_RETRIES) {
        await delay(TRUSTFI_LOOKUP_BACKOFF_MS * Math.pow(2, attempt));
      }
    }
  }

  const telemetry = emitTrustFiFailureTelemetry('dependency_lookup', lastError, context);
  return {
    ok: false,
    reconciliationRequired: true,
    error: buildErrorEnvelope(
      'TRUSTFI_DEPENDENCY_FAILURE',
      'TrustFi dependency lookup failed after bounded retries; reconciliation required.',
      context
    ),
    telemetry,
  };
}
=======

/**
 * Webhook Delivery SLA & Reliability
 *
 * Expected delivery latency (normal operation):
 * - p50: < 500ms from event emission to first delivery attempt
 * - p95: < 2s
 * - p99: < 5s
 *
 * Delivery states:
 * - normal: endpoint healthy, deliveries succeed on the first attempt.
 * - degraded: elevated latency or intermittent failures; retries are in progress.
 *   The circuit breaker may be half-open while probing recovery.
 * - paused: circuit breaker is open after repeated failures; deliveries are
 *   suspended until the cooldown elapses and a probe succeeds.
 *
 * Retry backoff:
 * Failed deliveries are retried with exponential backoff and jitter.
 * Attempt 1: immediate
 * Attempt 2: ~30s
 * Attempt 3: ~2m
 * Attempt 4: ~10m
 * Attempt 5: ~1h (final attempt)
 * After the final attempt the delivery is marked as failed and surfaced via
 * the webhook status endpoint.
 *
 * Circuit breaker:
 * - closed: normal delivery; failures are counted.
 * - open: after the failure threshold is exceeded, deliveries are paused for
 *   the cooldown window.
 * - half-open: after cooldown, a limited number of probe deliveries are allowed;
 *   success closes the breaker, failure reopens it.
 *
 * Status inspection:
 * Use GET /api/webhooks/:id/status to inspect the current delivery state,
 * recent attempts, and the circuit breaker state for a webhook.
 */

const options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'Webhook API',
      version: '1.0.0',
      description:
        'Webhook delivery API. See the module documentation for latency SLA, ' +
        'retry backoff, circuit breaker behavior, and status inspection.',
    },
    servers: [
      {
        url: '/api',
      },
    ],
  },
  apis: ['./backend/api/routes/*.js', './backend/api/controllers/*.js'],
};

const swaggerSpec = swaggerJsdoc(options);

// Preserve the existing exported swaggerSpec shape while exposing the
// TrustFi validation/telemetry helpers for regression checks.
swaggerSpec.trustfi = {
  validateTrustFiRequest,
  withBoundedLookup,
  emitTrustFiFailureTelemetry,
  extractTrustFiContext,
  TRUSTFI_LOOKUP_TIMEOUT_MS,
  TRUSTFI_LOOKUP_MAX_RETRIES,
};

module.exports = swaggerSpec;
