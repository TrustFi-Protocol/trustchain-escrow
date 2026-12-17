const swaggerJsdoc = require('swagger-jsdoc');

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
    components: {
      schemas: {
        TrustFiContext: {
          type: 'object',
          description:
            'TrustFi multi-asset operational context. Asset, fee, tenant, and ' +
            'settlement identifiers are always kept together in logs, errors, ' +
            'and reconciliation records.',
          required: ['asset', 'fee', 'tenant', 'settlement'],
          properties: {
            asset: {
              type: 'string',
              description: 'Asset identifier (e.g. XLM, USDC) involved in the operation.',
            },
            fee: {
              type: 'string',
              description: 'Fee identifier or fee amount applied to the operation.',
            },
            tenant: {
              type: 'string',
              description: 'Tenant identifier that owns the operation.',
            },
            settlement: {
              type: 'string',
              description: 'Settlement identifier used to reconcile the operation.',
            },
          },
        },
        StandardErrorEnvelope: {
          type: 'object',
          description:
            'Standard error envelope returned by the API. Matches ' +
            'backend/api/middleware/responseEnvelope.js and backend/lib/httpErrors.js.',
          required: ['success', 'error'],
          properties: {
            success: {
              type: 'boolean',
              enum: [false],
              description: 'Always false for error responses.',
            },
            error: {
              type: 'object',
              required: ['code', 'message'],
              properties: {
                code: {
                  type: 'string',
                  description: 'Stable machine-readable error code.',
                },
                message: {
                  type: 'string',
                  description: 'Human-readable error message.',
                },
                details: {
                  type: 'object',
                  description: 'Optional structured error details.',
                },
                context: {
                  $ref: '#/components/schemas/TrustFiContext',
                },
              },
            },
          },
        },
      },
      responses: {
        DependencyTimeout: {
          description:
            'A downstream dependency timed out while processing the TrustFi ' +
            'operation. The in-flight operation is retried with backoff and ' +
            'reconciled against the settlement identifier; no data is silently lost.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/StandardErrorEnvelope',
              },
            },
          },
        },
        OperatorRecovery: {
          description:
            'The operation requires operator recovery. The response carries the ' +
            'standard error envelope together with the TrustFi context (asset, ' +
            'fee, tenant, settlement) so the in-flight operation can be reconciled.',
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/StandardErrorEnvelope',
              },
            },
          },
        },
      },
    },
  },
  apis: ['./backend/api/routes/*.js', './backend/api/controllers/*.js'],
};

const swaggerSpec = swaggerJsdoc(options);

module.exports = swaggerSpec;
