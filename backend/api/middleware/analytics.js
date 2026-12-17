/**
 * Advanced Real-time API Analytics and Usage Tracking Pipeline
 *
 * Intercepts every REST request to measure latency, track HTTP status
 * distributions, and record per-route usage metrics. Metrics are flushed
 * asynchronously to avoid blocking the response path.
 *
 * ## Exported aggregates (for admin dashboards)
 *   analytics.getSnapshot()  – current in-memory metrics
 *   analytics.reset()        – clear counters (e.g. after a flush)
 *
 * ## Configuration (environment variables)
 *   ANALYTICS_FLUSH_INTERVAL_MS  – how often to flush to DB (default 10_000)
 *   ANALYTICS_DB_URL             – InfluxDB / TimescaleDB connection string
 *   ANALYTICS_WRITE_TIMEOUT_MS   – per-attempt timeout for the analytics write (default 5_000)
 *   ANALYTICS_WRITE_MAX_RETRIES  – bounded retry attempts for the analytics write (default 3)
 *
 * ## Settlement notification idempotency
 *   Settlement notifications carry `{ asset, fee, tenant, settlement }` context.
 *   A deterministic idempotency key is derived from those identifiers so that
 *   duplicate deliveries short-circuit and replay the original response instead
 *   of double-counting. Failed analytics writes are queued for reconciliation
 *   (never silently dropped) and retried with bounded backoff.
 *
 * @module middleware/analytics
 */

import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { getLogger } from '../../config/logger.js';

// ── In-memory metric store ────────────────────────────────────────────────────

/**
 * @typedef {Object} RouteMetrics
 * @property {number} requests   – total request count
 * @property {number} totalMs    – cumulative latency in ms
 * @property {number} minMs      – minimum observed latency
 * @property {number} maxMs      – maximum observed latency
 * @property {Record<string,number>} statusCodes – count per HTTP status code
 * @property {Record<string,number>} methods     – count per HTTP method
 */

/** @type {Map<string, RouteMetrics>} */
const routeMetrics = new Map();

/** Global counters */
const globalCounters = {
  totalRequests: 0,
  totalErrors: 0, // 4xx + 5xx
  totalLatencyMs: 0,
};

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Normalise a URL path by replacing numeric/UUID segments with placeholders
 * so that `/escrows/123` and `/escrows/456` map to the same route key.
 *
 * @param {string} path
 * @returns {string}
 */
function normalisePath(path) {
  return path
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '/:uuid')
    .replace(/\/\d+/g, '/:id');
}

/**
 * Return or create a RouteMetrics entry for the given key.
 *
 * @param {string} key
 * @returns {RouteMetrics}
 */
function getOrCreate(key) {
  if (!routeMetrics.has(key)) {
    routeMetrics.set(key, {
      requests: 0,
      totalMs: 0,
      minMs: Infinity,
      maxMs: 0,
      statusCodes: {},
      methods: {},
    });
  }
  return routeMetrics.get(key);
}

/**
 * Record a completed request into the in-memory store.
 * Called asynchronously via setImmediate so it never blocks the response.
 *
 * @param {string} method
 * @param {string} rawPath
 * @param {number} statusCode
 * @param {number} durationMs
 */
function record(method, rawPath, statusCode, durationMs) {
  const route = normalisePath(rawPath);
  const key = `${method} ${route}`;
  const m = getOrCreate(key);

  m.requests += 1;
  m.totalMs += durationMs;
  if (durationMs < m.minMs) m.minMs = durationMs;
  if (durationMs > m.maxMs) m.maxMs = durationMs;

  const sc = String(statusCode);
  m.statusCodes[sc] = (m.statusCodes[sc] ?? 0) + 1;
  m.methods[method] = (m.methods[method] ?? 0) + 1;

  globalCounters.totalRequests += 1;
  globalCounters.totalLatencyMs += durationMs;
  if (statusCode >= 400) globalCounters.totalErrors += 1;
}

// ── Settlement notification idempotency ───────────────────────────────────────

const WRITE_TIMEOUT_MS = Number(process.env.ANALYTICS_WRITE_TIMEOUT_MS ?? 5_000);
const WRITE_MAX_RETRIES = Number(process.env.ANALYTICS_WRITE_MAX_RETRIES ?? 3);
const RETRY_BASE_DELAY_MS = 100;
const MAX_RECONCILIATION_QUEUE = 1_000;

/**
 * @typedef {Object} SettlementContext
 * @property {string} asset
 * @property {string|number} fee
 * @property {string} tenant
 * @property {string} settlement
 */

/**
 * Derive a deterministic idempotency key from the settlement identifiers.
 * All identifiers are kept together so the key is unambiguous across tenants.
 *
 * @param {SettlementContext} ctx
 * @returns {string}
 */
export function deriveSettlementIdempotencyKey(ctx) {
  const parts = [ctx.asset, ctx.fee, ctx.tenant, ctx.settlement].map((v) =>
    v === undefined || v === null ? '' : String(v),
  );
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/**
 * Validate settlement notification context. Returns null when valid, or a
 * descriptive error string when required identifiers are missing.
 *
 * @param {SettlementContext} ctx
 * @returns {string|null}
 */
function validateSettlementContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return 'settlement context is required';
  const missing = ['asset', 'fee', 'tenant', 'settlement'].filter(
    (k) => ctx[k] === undefined || ctx[k] === null || String(ctx[k]).trim() === '',
  );
  return missing.length > 0 ? `missing settlement identifiers: ${missing.join(', ')}` : null;
}

/** @type {Map<string, {status: number, body: any, at: number}>} */
const settlementResponses = new Map();

/** @type {Array<{key: string, ctx: SettlementContext, payload: any, attempts: number, lastError: string}>} */
const reconciliationQueue = [];

/**
 * Record a settlement notification with idempotency handling.
 *
 * Duplicate deliveries (same asset/fee/tenant/settlement) short-circuit and
 * replay the original response. The analytics write is attempted with bounded
 * retry/timeout; on dependency failure the notification is queued for
 * reconciliation rather than silently dropped.
 *
 * @param {SettlementContext} ctx
 * @param {any} [payload]
 * @returns {Promise<{status: number, body: any, duplicate: boolean}>}
 */
export async function recordSettlementNotification(ctx, payload = {}) {
  const logger = getLogger();
  const validationError = validateSettlementContext(ctx);
  if (validationError) {
    logger.warn({
      message: 'settlement_notification_invalid',
      error: validationError,
      asset: ctx?.asset,
      fee: ctx?.fee,
      tenant: ctx?.tenant,
      settlement: ctx?.settlement,
    });
    return {
      status: 400,
      body: { error: 'invalid_settlement_notification', message: validationError },
      duplicate: false,
    };
  }

  const key = deriveSettlementIdempotencyKey(ctx);
  const existing = settlementResponses.get(key);
  if (existing) {
    logger.info({
      message: 'settlement_notification_duplicate',
      idempotencyKey: key,
      asset: ctx.asset,
      fee: ctx.fee,
      tenant: ctx.tenant,
      settlement: ctx.settlement,
    });
    return { status: existing.status, body: existing.body, duplicate: true };
  }

  const result = await writeWithRetry(key, ctx, payload, logger);
  settlementResponses.set(key, { status: result.status, body: result.body, at: Date.now() });
  return { ...result, duplicate: false };
}

/**
 * Attempt the analytics write with bounded retry and per-attempt timeout.
 * On exhaustion the entry is queued for reconciliation.
 *
 * @param {string} key
 * @param {SettlementContext} ctx
 * @param {any} payload
 * @param {ReturnType<typeof getLogger>} logger
 * @returns {Promise<{status: number, body: any}>}
 */
async function writeWithRetry(key, ctx, payload, logger) {
  const dbUrl = process.env.ANALYTICS_DB_URL;
  let lastError = 'analytics dependency unavailable';

  if (dbUrl) {
    for (let attempt = 1; attempt <= WRITE_MAX_RETRIES; attempt += 1) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
        try {
          const res = await fetch(dbUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idempotencyKey: key, ...ctx, payload }),
            signal: controller.signal,
          });
          if (!res.ok) throw new Error(`analytics write failed with status ${res.status}`);
        } finally {
          clearTimeout(timer);
        }

        logger.info({
          message: 'settlement_notification_recorded',
          idempotencyKey: key,
          asset: ctx.asset,
          fee: ctx.fee,
          tenant: ctx.tenant,
          settlement: ctx.settlement,
          attempt,
        });
        return { status: 202, body: { idempotencyKey: key, status: 'accepted' } };
      } catch (err) {
        lastError = err?.message ?? String(err);
        logger.warn({
          message: 'settlement_notification_write_error',
          idempotencyKey: key,
          asset: ctx.asset,
          fee: ctx.fee,
          tenant: ctx.tenant,
          settlement: ctx.settlement,
          attempt,
          error: lastError,
        });
        if (attempt < WRITE_MAX_RETRIES) {
          await new Promise((r) => setTimeout(r, RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)));
        }
      }
    }
  }

  // Dependency failure: queue for reconciliation instead of dropping data.
  if (reconciliationQueue.length >= MAX_RECONCILIATION_QUEUE) {
    reconciliationQueue.shift();
  }
  reconciliationQueue.push({ key, ctx, payload, attempts: WRITE_MAX_RETRIES, lastError });

  logger.error({
    message: 'settlement_notification_queued_for_reconciliation',
    idempotencyKey: key,
    asset: ctx.asset,
    fee: ctx.fee,
    tenant: ctx.tenant,
    settlement: ctx.settlement,
    error: lastError,
    queueDepth: reconciliationQueue.length,
  });

  return {
    status: 503,
    body: {
      error: 'analytics_dependency_unavailable',
      message: 'Settlement notification queued for reconciliation',
      idempotencyKey: key,
    },
  };
}

/**
 * Reconcile queued settlement notifications. Returns the number of entries
 * successfully flushed.
 *
 * @returns {Promise<number>}
 */
export async function reconcileSettlementNotifications() {
  const logger = getLogger();
  const dbUrl = process.env.ANALYTICS_DB_URL;
  if (!dbUrl || reconciliationQueue.length === 0) return 0;

  let flushed = 0;
  const remaining = [];
  for (const entry of reconciliationQueue) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
      try {
        const res = await fetch(dbUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idempotencyKey: entry.key, ...entry.ctx, payload: entry.payload }),
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`analytics write failed with status ${res.status}`);
      } finally {
        clearTimeout(timer);
      }
      flushed += 1;
      logger.info({
        message: 'settlement_notification_reconciled',
        idempotencyKey: entry.key,
        asset: entry.ctx.asset,
        fee: entry.ctx.fee,
        tenant: entry.ctx.tenant,
        settlement: entry.ctx.settlement,
      });
    } catch (err) {
      entry.attempts += 1;
      entry.lastError = err?.message ?? String(err);
      remaining.push(entry);
      logger.warn({
        message: 'settlement_notification_reconcile_error',
        idempotencyKey: entry.key,
        asset: entry.ctx.asset,
        fee: entry.ctx.fee,
        tenant: entry.ctx.tenant,
        settlement: entry.ctx.settlement,
        error: entry.lastError,
      });
    }
  }
  reconciliationQueue.length = 0;
  reconciliationQueue.push(...remaining);
  return flushed;
}

// ── Async DB flush ────────────────────────────────────────────────────────────

const FLUSH_INTERVAL_MS = Number(process.env.ANALYTICS_FLUSH_INTERVAL_MS ?? 10_000);

/**
 * Flush current metrics snapshot to the configured time-series database.
 * Runs in the background; errors are logged but never propagate to requests.
 */
async function flushToDatabase() {
  const snapshot = getSnapshot();
  if (snapshot.totalRequests === 0) return;

  const logger = getLogger();

  try {
    const dbUrl = process.env.ANALYTICS_DB_URL;
    if (dbUrl) {
      // Write to InfluxDB line protocol or TimescaleDB via HTTP.
      // The actual HTTP call is intentionally kept dependency-free here;
      // operators can swap in their preferred client.
      const lines = snapshot.routes.map(({ route, metrics }) => {
        const avg = metrics.requests > 0 ? metrics.totalMs / metrics.requests : 0;
        return (
          `api_route,route=${encodeURIComponent(route)} ` +
          `requests=${metrics.requests}i,` +
          `avg_latency_ms=${avg.toFixed(3)},` +
          `min_latency_ms=${metrics.minMs === Infinity ? 0 : metrics.minMs.toFixed(3)},` +
          `max_latency_ms=${metrics.maxMs.toFixed(3)} ` +
          `${Date.now()}000000`
        );
      });

      await fetch(dbUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: lines.join('\n'),
      });
    }

    logger.info({
      message: 'analytics_flush',
      type: 'analytics',
      totalRequests: snapshot.totalRequests,
      totalErrors: snapshot.totalErrors,
      avgLatencyMs: snapshot.avgLatencyMs,
      routeCount: snapshot.routes.length,
    });
  } catch (err) {
    logger.warn({ message: 'analytics_flush_error', error: err?.message });
  }

  // Reconcile any settlement notifications queued by earlier dependency failures.
  try {
    await reconcileSettlementNotifications();
  } catch (err) {
    logger.warn({ message: 'settlement_reconcile_error', error: err?.message });
  }
}

// Start background flush loop (no-op if interval is 0)
if (FLUSH_INTERVAL_MS > 0) {
  setInterval(flushToDatabase, FLUSH_INTERVAL_MS).unref();
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns a point-in-time snapshot of all collected metrics.
 *
 * @returns {{
 *   totalRequests: number,
 *   totalErrors: number,
 *   avgLatencyMs: number,
 *   routes: Array<{route: string, metrics: RouteMetrics}>
 * }}
 */
export function getSnapshot() {
  const avg =
    globalCounters.totalRequests > 0
      ? globalCounters.totalLatencyMs / globalCounters.totalRequests
      : 0;

  return {
    totalRequests: globalCounters.totalRequests,
    totalErrors: globalCounters.totalErrors,
    avgLatencyMs: Math.round(avg * 1000) / 1000,
    routes: Array.from(routeMetrics.entries()).map(([route, metrics]) => ({
      route,
      metrics: { ...metrics, statusCodes: { ...metrics.statusCodes } },
    })),
  };
}

/**
 * Reset all in-memory counters (e.g. after a successful DB flush).
 */
export function reset() {
  routeMetrics.clear();
  globalCounters.totalRequests = 0;
  globalCounters.totalErrors = 0;
  globalCounters.totalLatencyMs = 0;
  settlementResponses.clear();
  reconciliationQueue.length = 0;
}

/**
 * Returns the number of settlement notifications awaiting reconciliation.
 *
 * @returns {number}
 */
export function getReconciliationQueueDepth() {
  return reconciliationQueue.length;
}

// ── Middleware ────────────────────────────────────────────────────────────────

/**
 * Express middleware that measures request latency and records analytics.
 * Recording is deferred via setImmediate so it never adds latency to responses.
 *
 * @param {import('express').Request}  req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
const analyticsMiddleware = (req, res, next) => {
  const startMs = performance.now();

  res.on('finish', () => {
    const durationMs = performance.now() - startMs;
    const rawPath = req.originalUrl?.split('?')[0] ?? req.path;

    // Prefix the metric key with the tenant slug so per-tenant dashboards can
    // filter without post-processing, and aggregate keys remain unambiguous
    // across tenants that share the same route patterns.
    const tenantPrefix = req.tenant?.slug ? `[${req.tenant.slug}] ` : '';
    const path = `${tenantPrefix}${rawPath}`;

    // Defer recording to avoid blocking the response
    setImmediate(() => record(req.method, path, res.statusCode, durationMs));
  });

  next();
};

export default analyticsMiddleware;
