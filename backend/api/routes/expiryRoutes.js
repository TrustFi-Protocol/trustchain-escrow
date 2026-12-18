/**
 * Expiry Routes
 *
 * Endpoints for managing the escrow auto-expiry background job.
 * All routes require authentication.
 *
 * GET  /api/expiry/status       — get background job status
 * POST /api/expiry/run          — manually trigger a run (admin)
 * GET  /api/expiry/pending      — list escrows pending expiry
 */

import express from 'express';
import expiryController from '../controllers/expiryController.js';
import authMiddleware from '../middleware/auth.js';
import { isTimeout, operationContext, recordTimeout } from '../../lib/slaMetrics.js';

const router = express.Router();
const running = new Set();

// The global request deadline sends a 503 but cannot cancel a database write.
// Keep the tenant lock until the controller actually settles.
router.use((req, res, next) => {
  const send = res.json.bind(res);
  const startedAt = Date.now();
  const context = operationContext(req);
  let reconcile;
  res.json = (body) => {
    const failure = body?.error;
    const partial = body?.data?.errors;
    if (res.headersSent || res.destroyed) {
      reconcile?.(failure ? 'failed' : partial?.length ? 'partial' : 'completed');
      return res;
    }

    const operation = req.route?.path?.slice(1) ?? 'auth';
    if (!failure) {
      if (Array.isArray(partial) && partial.length) {
        req.log?.warn({ ...context, operation, requestId: req.id, failed: partial.length },
          'Expiry batch partially failed');
      }
      if (Array.isArray(partial) && partial.some((message) => isTimeout({ message }))) {
        recordTimeout(req, 'expiry', operation, startedAt);
      }
      return send(body);
    }

    const message = typeof failure === 'string' ? failure : failure.message;
    const code = failure.code ?? body.code ??
      (res.statusCode === 401 ? 'UNAUTHORIZED' : 'INTERNAL_ERROR');
    if (isTimeout({ code, message })) {
      reconcile = recordTimeout(req, 'expiry', operation, startedAt);
    }
    req.log?.warn({ ...context, operation, code, requestId: req.id }, 'Expiry request failed');
    return send({ error: { code, message, fields: { ...failure.fields, ...context } } });
  };
  next();
});
router.use(authMiddleware);

/**
 * @route  GET /api/expiry/status
 * @desc   Get the current status of the expiry background job
 */
router.get('/status', expiryController.getStatus);

/**
 * @route  POST /api/expiry/run
 * @desc   Manually trigger a single run of the expiry job
 */
router.post('/run', async (req, res) => {
  const size = req.query.batchSize ?? req.body?.batchSize;
  if (size !== undefined && (!['number', 'string'].includes(typeof size) ||
      !/^\d+$/.test(String(size)) || !Number.isSafeInteger(Number(size)) || Number(size) < 1)) {
    return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid batchSize' } });
  }
  const tenant = req.tenant?.id ?? 'default';
  if (running.has(tenant)) {
    return res.status(409).json({ error: {
      code: 'REQUEST_IN_FLIGHT', message: 'Expiry run in progress. Check status before retrying.',
    } });
  }
  if (res.headersSent || res.destroyed) return;
  running.add(tenant);
  try {
    await expiryController.triggerRun(req, res);
  } finally {
    running.delete(tenant);
  }
});

/**
 * @route  GET /api/expiry/pending
 * @desc   List escrows currently past their deadline but not yet expired
 */
router.get('/pending', expiryController.listPendingExpirations);

export default router;
