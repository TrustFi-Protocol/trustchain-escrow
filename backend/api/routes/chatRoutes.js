import express from 'express';
import authMiddleware from '../middleware/auth.js';
import { distributeRoomKey, getRoomKey, sendMessage, getMessages } from '../controllers/chatController.js';
import { dependencyTimeoutsTotal, dependencyTimeoutDuration } from '../../lib/metrics.js';

const router = express.Router();
router.use(authMiddleware);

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

// Use the server's existing timeout budget. A timeout does not cancel a
// database write. Read back the room key or messages before retrying a POST.
// GETs may be retried after backoff. No automatic replay or second timer.
function observeChat(operation) {
  return (req, res, next) => {
    const started = performance.now();
    const escrowId = req.params.escrowId;
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.headersSent || res.destroyed) return res;
      const status = res.statusCode;
      if (status < 400) return json(body);

      const fields = context(req);
      // Controllers currently turn caught Prisma failures into 500 strings.
      const deadline = body?.code === 'REQUEST_TIMEOUT';
      const timeout = deadline || status === 504 || (status >= 500 &&
        /\b(?:ETIMEDOUT|P1008|P2024|timeout|timed out)\b/i.test(body?.error ?? ''));
      if (timeout) {
        // Bound cardinality. Full identifiers belong in the log, never in labels.
        const labels = { dependency: deadline ? 'request' : 'prisma', operation };
        for (const [key, value] of Object.entries(fields)) {
          labels[key] = value === null ? 'missing' : 'present';
        }
        dependencyTimeoutsTotal.inc(labels);
        dependencyTimeoutDuration.observe(labels, performance.now() - started);
      }
      req.log?.warn?.({ requestId: req.id, operation, escrowId, status, timeout,
        reconcileBeforeRetry: status >= 500 && req.method === 'POST', ...fields }, 'Chat request failed');
      return json({ ...body, fields });
    };
    next();
  };
}

router.post('/:escrowId/room-key', observeChat('distributeRoomKey'), distributeRoomKey);
router.get('/:escrowId/room-key', observeChat('getRoomKey'), getRoomKey);
router.post('/:escrowId/messages', observeChat('sendMessage'), sendMessage);
router.get('/:escrowId/messages', observeChat('getMessages'), getMessages);

export default router;
