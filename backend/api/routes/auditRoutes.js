/**
 * Audit Routes
 *
 * Provides search and export endpoints for the audit log.
 * All routes require admin authentication.
 *
 * @module routes/auditRoutes
 */

import express from 'express';
import adminAuth from '../middleware/adminAuth.js';
import auditService from '../../services/auditService.js';

const router = express.Router();

// Correlation only. Never use client-supplied metadata to authorise a request.
function context(req, source = req.body) {
  const id = (v) => typeof v === 'string' && v.length <= 128 && !/[\x00-\x1f]/.test(v)
    ? v : Number.isSafeInteger(v) ? v : null;
  return {
    asset: id(req.assetId ?? source?.assetId ?? source?.asset ?? req.get('x-asset-id')),
    fee: id(req.feeId ?? source?.feeId ?? source?.fee ?? req.get('x-fee-id')),
    tenant: id(req.tenantId ?? req.tenant?.id),
    settlement: id(req.settlementId ?? source?.settlementId ?? source?.settlement ?? req.get('x-settlement-id')),
  };
}

// Includes direct JSON failures from authentication middleware and the global timeout.
// Preserve successful payloads, HTTP status, lockout codes and timeout metadata.
router.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.headersSent || res.destroyed) return res;
    const status = res.statusCode;
    if (status < 400 || typeof body?.error !== 'string') return json(body);

    const { error, code, ...extra } = body;
    const fields = context(req, req.query);
    const fallback = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN',
      404: 'NOT_FOUND', 429: 'TOO_MANY_REQUESTS', 500: 'INTERNAL_SERVER_ERROR',
      503: 'SERVICE_UNAVAILABLE', 504: 'GATEWAY_TIMEOUT' };
    const failure = code || fallback[status] || `HTTP_${status}`;
    const message = failure === 'DEPENDENCY_TIMEOUT' ? 'Dependency timed out.'
      : status >= 500 && code !== 'REQUEST_TIMEOUT' ? 'Internal server error' : error;
    req.log?.warn?.({ requestId: req.id, status, code: failure, ...fields }, 'Audit request failed');
    return json({ ...extra, error: { code: failure, message, fields } });
  };
  next();
});

router.use(adminAuth);

// Errors use { error: { code, message, fields } }. Retry reads after backoff.
router.use((req, res, next) => {
  const { from, to } = req.query;
  const invalidDate = [from, to].some((v) =>
    v !== undefined && (typeof v !== 'string' || !Number.isFinite(Date.parse(v))));
  if (invalidDate || Date.parse(from) > Date.parse(to)) {
    return res.status(400).json({ error: 'Invalid audit date range.' });
  }
  next();
});

/**
 * @route  GET /api/audit
 * @desc   Search audit logs with optional filters and pagination.
 * @query  category, action, actor, resourceId, from (ISO), to (ISO), page, limit
 */
router.get('/', async (req, res) => {
  for (const value of [req.query.page, req.query.limit]) {
    if (value !== undefined && (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)
      || !Number.isSafeInteger(Number(value)))) {
      return res.status(400).json({ error: 'Page and limit must be positive integers.' });
    }
  }
  const result = await auditService.search(req.query);
  if (!res.headersSent && !res.destroyed) res.json(result);
});

/**
 * @route  GET /api/audit/export
 * @desc   Export audit logs as a CSV file (max 10 000 rows).
 * @query  category, action, actor, resourceId, from (ISO), to (ISO)
 */
router.get('/export', async (req, res) => {
  const csv = await auditService.exportCsv(req.query);
  if (res.headersSent || res.destroyed) return;
  const filename = `audit-export-${Date.now()}.csv`;
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv);
});

// Express 5 forwards rejected handlers here. Never replay a write on timeout.
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.statusCode ?? err.status;
  const clientError = Number.isInteger(status) && status >= 400 && status < 500;
  const timeout = ['ETIMEDOUT', 'P1008', 'P2024'].includes(err.code) || status === 504;
  return res.status(timeout ? 504 : clientError ? status : 500).json({
    error: clientError ? (err.message || 'Invalid request') : 'Internal server error',
    code: timeout ? 'DEPENDENCY_TIMEOUT' : clientError ? err.code : 'INTERNAL_SERVER_ERROR',
  });
});

export default router;
