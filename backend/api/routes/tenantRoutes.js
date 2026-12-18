import express from 'express';
import tenantController from '../controllers/tenantController.js';
import { tenantRouteRequestsTotal, tenantRouteDurationMs } from '../../lib/metrics.js';

const router = express.Router();

/**
 * Structured metrics for tenant routes. Outcome is `success`, `client_error`, `error`
 * or `timeout` (connection closed before a response was sent). Labels use the route
 * pattern and tenant slug, never raw ids from the URL, to bound cardinality.
 */
router.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  const tenant = req.tenant?.slug ?? '_global';
  let responded = false;

  const record = (outcome) => {
    const labels = { route: `${req.baseUrl}${req.route?.path ?? '(unmatched)'}`, tenant, outcome };
    tenantRouteRequestsTotal.inc(labels);
    tenantRouteDurationMs.observe(labels, Number(process.hrtime.bigint() - startedAt) / 1e6);
  };

  res.on('finish', () => {
    responded = true;
    const status = res.statusCode;
    record(status >= 500 ? 'error' : status >= 400 ? 'client_error' : 'success');
  });
  res.on('close', () => {
    if (!responded) record('timeout');
  });
  next();
});

router.get('/', tenantController.getCurrentTenant);

export default router;
