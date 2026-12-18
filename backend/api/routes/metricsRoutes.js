/**
 * Metrics & Health Routes
 *
 * GET /metrics  — Prometheus text format (protected by METRICS_TOKEN if set)
 * GET /health   — Enhanced liveness/readiness check
 */

import express from 'express';
import { register, cacheSize } from '../../lib/metrics.js';
import cache from '../../lib/cache.js';
import { createSingleFlight } from '../../lib/operationalControls.js';

const router = express.Router();
const collect = createSingleFlight();

// ── Optional bearer-token protection for /metrics ─────────────────────────────
function metricsAuth(req, res, next) {
  const token = process.env.METRICS_TOKEN;
  const authorized = token
    ? req.headers.authorization === `Bearer ${token}`
    : !req.tenant && !req.user?.tenantId &&
      req.headers['x-tenant-id'] == null && req.headers['x-tenant-slug'] == null;

  // The registry is global. Tenant credentials alone cannot grant access.
  const context = {
    tenantId: req.tenant?.id ?? req.user?.tenantId ?? null,
    asset: typeof req.query.asset === 'string' ? req.query.asset : null,
    fee: typeof req.query.fee === 'string' ? req.query.fee : null,
    settlementId: typeof req.query.settlementId === 'string' ? req.query.settlementId : null,
  };
  res.once('finish', () => {
    req.log?.info({ ...context, authorized, status: res.statusCode }, 'Metrics access');
  });
  if (!authorized) return res.status(401).json({ error: 'Unauthorized' });
  return next();
}

router.get('/', metricsAuth, async (_req, res) => {
  try {
    // Only concurrent authorized scrapes share work. A later scrape collects afresh.
    const snapshot = await collect('registry', () => {
      cacheSize.set(cache.size());
      return register.metrics();
    });
    if (res.headersSent || res.destroyed) return;
    res.set('Content-Type', register.contentType);
    res.end(snapshot);
  } catch (err) {
    if (!res.headersSent && !res.destroyed) res.status(500).end(err.message);
  }
});

export default router;
