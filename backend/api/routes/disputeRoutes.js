import { AsyncResource } from 'node:async_hooks';
import express from 'express';
import disputeController from '../controllers/disputeController.js';
import { buildCacheKey, cacheResponse, invalidateOn, TTL } from '../middleware/cache.js';
import authMiddleware from '../middleware/auth.js';
import { requireMfa } from '../middleware/mfaAuth.js';
import { checkPermission, ROLES } from '../middleware/roleGuard.js';
import { idempotencyMiddleware } from '../../lib/idempotency.js';
import { handleUploadError } from '../middleware/fileUpload.js';
import {
  validate,
  disputeListQueryRules,
  disputeEscrowIdParamRules,
} from '../middleware/validation.js';
import auditService from '../../services/auditService.js';
import { getCurrentTenantId, isTenantScopeBypassed } from '../../lib/tenantContext.js';

const router = express.Router();

// Observe auth failures as well as controller responses. A closed connection
// leaves the outcome unknown. Check the resource before retrying any write.
router.use((req, res, next) => {
  // Keep Prisma's tenant context when the HTTP server emits finish/close.
  const record = AsyncResource.bind(() => {
    res.off('finish', record);
    res.off('close', record);
    const statusCode = res.writableFinished ? res.statusCode : 499;
    const input = req.body?.filters ?? req.body ?? {};
    const field = (name, header) => {
      const value = input[name] ?? req.query[name] ?? req.get(header);
      return typeof value === 'string' ? value.slice(0, 128) : Number.isFinite(value) ? value : null;
    };
    const metadata = {
      tenant: req.tenant?.id ?? null,
      asset: field('assetId', 'x-asset-id') ?? field('asset', 'x-asset-code') ?? field('assetCode', 'x-asset-code'),
      fee: field('feeId', 'x-fee-id') ?? field('fee', 'x-fee-amount') ?? field('feeAmount', 'x-fee-amount'),
      settlement: field('settlementId', 'x-settlement-id') ?? field('settlement', 'x-settlement-id'),
      requestId: req.id,
      method: req.method,
      route: req.route?.path,
      resourceId: req.params?.id ?? req.params?.escrowId ?? req.params?.appealId ?? null,
      reconcileBeforeRetry: req.method !== 'GET' && (statusCode === 499 || statusCode >= 500),
    };
    if (statusCode >= 400) {
      req.log?.warn?.({ ...metadata, statusCode }, 'Dispute request failed');
    }
    void auditService.log({
      category: auditService.AuditCategory.DISPUTE,
      action: 'DISPUTE_ACCESS',
      actor: req.user?.address ?? req.user?.userId ?? 'anonymous',
      statusCode,
      metadata,
    });
  });
  res.once('finish', record);
  res.once('close', record);
  next();
});

router.use(authMiddleware);

function assertTenant(req, res, next) {
  if (!req.user?.address && !req.user?.userId) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const tenant = req.tenant;
  if (!tenant?.id || !tenant.slug || tenant.status !== 'active' ||
      getCurrentTenantId() !== tenant.id || isTenantScopeBypassed()) {
    return res.status(403).json({ error: 'Access denied' });
  }
  for (const source of [req.user, req.dispute, req.query, req.body, req.body?.filters]) {
    if ((source?.tenantId !== undefined && source.tenantId !== tenant.id) ||
        (source?.tenant !== undefined && source.tenant !== tenant.id && source.tenant !== tenant.slug)) {
      return res.status(403).json({ error: 'Access denied' });
    }
  }
  next();
}

router.use(assertTenant);

// Express strips the mount point from req.path. Keep dispute responses
// separate from other routers with the same relative path.
const disputeCache = (options) => cacheResponse({
  ...options,
  keyFn: (req) => `${buildCacheKey(req)}:disputes:${req.tenant.id}`,
});

// The shared replay cache already includes the authenticated actor and path.
// Scope the key to this tenant too, leaving the original request intact.
function tenantIdempotency(req, res, next) {
  const key = req.headers['idempotency-key'];
  if (!key) return next();
  const scoped = Object.create(req);
  scoped.headers = { ...req.headers, 'idempotency-key': JSON.stringify([req.tenant.id, key]) };
  return idempotencyMiddleware(scoped, res, next);
}

// ── List / Get ────────────────────────────────────────────────────────────────

router.get(
  '/',
  validate(disputeListQueryRules),
  disputeCache({ ttl: TTL.LIST, tags: ['disputes'] }),
  disputeController.listDisputes,
);

router.get(
  '/history',
  disputeCache({ ttl: TTL.LIST, tags: ['disputes', 'disputes:history'] }),
  disputeController.getResolutionHistory,
);

router.get(
  '/:escrowId',
  validate(disputeEscrowIdParamRules),
  disputeCache({
    ttl: TTL.DETAIL,
    tags: (req) => ['disputes', `dispute:${req.params.escrowId}`],
  }),
  disputeController.getDispute,
);

// ── Evidence ──────────────────────────────────────────────────────────────────

router.post(
  '/:id/evidence',
  invalidateOn({ tags: (req) => [`dispute:${req.params.id}`, 'disputes'] }),
  disputeController.uploadEvidence,
  assertTenant, // Multipart fields and the selected dispute are now available.
  tenantIdempotency,
  disputeController.postEvidence,
  handleUploadError,
);

router.get(
  '/:id/evidence',
  disputeCache({
    ttl: TTL.DETAIL,
    tags: (req) => [`dispute:${req.params.id}`],
  }),
  disputeController.listEvidence,
);

// ── Automated Resolution ──────────────────────────────────────────────────────

router.post(
  '/:id/resolve/auto',
  invalidateOn({
    tags: (req) => [`dispute:${req.params.id}`, `escrow:${req.params.id}`, 'disputes', 'escrows'],
  }),
  disputeController.autoResolve,
);

router.get(
  '/:id/resolve/recommendation',
  disputeCache({
    ttl: TTL.DETAIL,
    tags: (req) => [`dispute:${req.params.id}`],
  }),
  disputeController.getRecommendation,
);

// ── Arbiter Resolution (requires 2FA for Arbitrator and Admin roles) ──────────

/**
 * POST /api/disputes/:id/resolve
 * Arbiter-initiated manual dispute resolution.
 * Requires MFA verification to prevent unauthorized resolutions.
 */
router.post(
  '/:id/resolve',
  checkPermission(ROLES.ARBITRATOR, 'resolve_dispute'),
  requireMfa,
  invalidateOn({
    tags: (req) => [`dispute:${req.params.id}`, `escrow:${req.params.id}`, 'disputes', 'escrows'],
  }),
  disputeController.autoResolve,
);

// ── Appeals ───────────────────────────────────────────────────────────────────

router.post(
  '/:id/appeals',
  tenantIdempotency,
  invalidateOn({ tags: (req) => [`dispute:${req.params.id}`, 'disputes'] }),
  disputeController.postAppeal,
);

router.patch(
  '/appeals/:appealId',
  requireMfa,
  invalidateOn({ tags: ['disputes'] }),
  disputeController.patchAppeal,
);

export default router;
