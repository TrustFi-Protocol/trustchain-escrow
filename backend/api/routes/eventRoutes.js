import express from 'express';
import eventController from '../controllers/eventController.js';
import { cacheResponse, TTL } from '../middleware/cache.js';
import adminAuth from '../middleware/adminAuth.js';
import { idempotencyMiddleware } from '../../lib/idempotency.js';
import { operationContext } from '../../lib/slaMetrics.js';

const router = express.Router();

function deliveryKey(req, res, next) {
  if (res.headersSent || res.destroyed) return;
  const key = req.get('Idempotency-Key');
  const { status, attemptedAt } = req.body ?? {};
  const context = operationContext(req);
  const send = res.json.bind(res);
  res.json = (body) => {
    if (res.destroyed) return res;
    if (body?.error) {
      const error = typeof body.error === 'string'
        ? { code: res.statusCode === 404 ? 'NOT_FOUND' : body.code ?? 'DELIVERY_ERROR', message: body.error }
        : body.error;
      return send({ error: { ...error, fields: context } });
    }
    return send(body);
  };
  res.once('finish', () => {
    if (res.statusCode >= 400 || status === 'failure') {
      req.log?.warn({ ...context, requestId: req.id, eventId: req.params.id,
        status, httpStatus: res.statusCode }, 'Delivery report failed');
    }
  });
  if (!req.tenant?.id || !/^[1-9]\d*$/.test(req.params.id) || Number(req.params.id) > 2147483647) {
    return res.status(400).json({ error: 'Valid tenant and event id required' });
  }
  if (!key || !/^[!-~]{1,128}$/.test(key)) {
    return res.status(400).json({ error: 'Invalid or missing Idempotency-Key' });
  }
  if (!['success', 'failure'].includes(status) ||
      (attemptedAt !== undefined && (!Number.isSafeInteger(attemptedAt) ||
        attemptedAt < 0 || attemptedAt > 8640000000000000))) {
    return res.status(400).json({ error: 'Invalid status or attemptedAt' });
  }

  // Scope keys to the resolved tenant and event across operator retries.
  // Include context headers in payload conflict detection without changing req.
  const scoped = {
    method: req.method,
    baseUrl: req.baseUrl,
    path: `/${req.params.id}/delivery`,
    headers: req.headers,
    user: { address: JSON.stringify(['delivery', req.tenant.id]) },
    body: { context, payload: req.body },
  };
  return idempotencyMiddleware(scoped, res, next);
}

router.post('/:id/delivery', adminAuth, deliveryKey, eventController.recordDelivery);

// Event data is append-only — short TTL is fine, no invalidation needed.

router.get(
  '/types',
  cacheResponse({ ttl: TTL.STATIC, tags: ['events:types'] }),
  eventController.listEventTypes,
);

router.get(
  '/stats',
  cacheResponse({ ttl: TTL.EVENTS, tags: ['events:stats'] }),
  eventController.getEventStats,
);

router.get(
  '/escrow/:escrowId',
  cacheResponse({
    ttl: TTL.EVENTS,
    tags: (req) => ['events', `events:escrow:${req.params.escrowId}`],
  }),
  eventController.listEscrowEvents,
);

router.get(
  '/:id',
  cacheResponse({
    ttl: TTL.STATIC,
    tags: (req) => [`event:${req.params.id}`],
  }),
  eventController.getEvent,
);

router.get('/', cacheResponse({ ttl: TTL.EVENTS, tags: ['events'] }), eventController.listEvents);

export default router;
