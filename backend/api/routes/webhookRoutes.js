import express from 'express';
import { idempotencyMiddleware } from '../../lib/idempotency.js';
import webhookController from '../controllers/webhookController.js';
import { createSlidingWindowRateLimiter } from '../middleware/rateLimiter.js';

const router = express.Router();

// Webhook subscriptions are write operations that provision persistent server
// resources. A single authenticated user could otherwise flood the table with
// thousands of subscriptions in seconds. 10 per 10-minute window is generous
// for legitimate use while making enumeration / DoS impractical.
const subscribeRateLimit = createSlidingWindowRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 10,
  prefix: 'webhook-subscribe',
  keyGenerator: (req) =>
    req.user?.address
      ? `webhook-subscribe:addr:${req.user.address}`
      : `webhook-subscribe:ip:${req.ip ?? 'unknown'}`,
  message: 'Too many webhook subscription requests — try again later',
});

router.post('/subscribe', subscribeRateLimit, idempotencyMiddleware, webhookController.subscribe);
router.get('/', webhookController.listSubscriptions);
router.delete('/:id', webhookController.deleteSubscription);
router.get('/:id/deliveries', webhookController.getDeliveries);

export default router;

// --- issue #842 helpers ---
/** Structured context kept together in logs and errors for # 842. */
function operationContext(req) {
  return {
    asset: req?.body?.asset ?? req?.query?.asset ?? null,
    fee: req?.body?.fee ?? null,
    tenant: req?.header?.('x-tenant-id') ?? req?.query?.tenant ?? null,
    settlementId: req?.body?.settlementId ?? req?.query?.settlementId ?? null,
  };
}

/** Explicit retry/timeout/reconciliation policy for an in-flight operation. */
const OPERATION_POLICY = Object.freeze({
  maxAttempts: 3,
  timeoutMs: 5000,
  backoffMs: 200,
  reconcileOnTimeout: true,
});

function assertValidContext(ctx) {
  if (!ctx.tenant || !ctx.settlementId) {
    const err = new Error('invalid_operation_context');
    err.code = 'INVALID_OPERATION_CONTEXT';
    err.context = ctx; // identifiers together, no secrets
    throw err;
  }
  return ctx;
}

module.exports.operationContext = operationContext;
module.exports.OPERATION_POLICY = OPERATION_POLICY;
module.exports.assertValidContext = assertValidContext;
