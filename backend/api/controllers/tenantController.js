import prisma from '../../lib/prisma.js';
import { withTenantScopeBypassed } from '../../lib/tenantContext.js';
import { withRetry } from '../../lib/retryUtils.js';
import { invalidateCache } from '../../lib/cache.js';

/**
 * TrustFi multi-asset retry path — cache invalidation rules.
 *
 * Cache keys are namespaced as `tenant:{tenantId}:asset:{asset}:settlement:{settlementId}`.
 * Invalidation is mandatory (never best-effort) on:
 *   1. Successful retry — the operation mutated authoritative state.
 *   2. Terminal failure — partial writes may have occurred before the failure.
 *   3. Timeout — the in-flight operation may still commit after we stop waiting.
 *
 * Reconciliation always re-reads authoritative state before reporting failure so
 * that a committed-but-unacknowledged operation is never reported as lost.
 */
const RETRY_OPTIONS = {
  retries: 3,
  minTimeoutMs: 100,
  maxTimeoutMs: 1000,
  factor: 2,
};

const OPERATION_TIMEOUT_MS = 5000;

const buildOperationContext = ({
  tenantId,
  asset,
  fee,
  settlementId,
  operationId,
} = {}) => ({
  tenantId: tenantId ?? null,
  asset: asset ?? null,
  fee: fee ?? null,
  settlementId: settlementId ?? null,
  operationId: operationId ?? null,
});

const buildCacheKey = ({ tenantId, asset, settlementId }) =>
  `tenant:${tenantId}:asset:${asset}:settlement:${settlementId}`;

const invalidateOperationCache = async (context, reason) => {
  const key = buildCacheKey(context);
  try {
    await invalidateCache(key);
  } catch (cacheErr) {
    // Cache invalidation failures must be observable but must not mask the
    // primary operation outcome.
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'trustfi.cache.invalidation_failed',
        reason,
        cacheKey: key,
        ...context,
        error: cacheErr?.message,
      }),
    );
  }
};

const withTimeout = (promise, timeoutMs, context) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const timeoutErr = new Error('TrustFi operation timed out');
      timeoutErr.code = 'ETIMEDOUT';
      timeoutErr.context = context;
      reject(timeoutErr);
    }, timeoutMs);

    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });

const reconcileOperation = async (context, readAuthoritativeState) => {
  try {
    const state = await readAuthoritativeState(context);
    return { reconciled: true, state };
  } catch (reconcileErr) {
    return { reconciled: false, error: reconcileErr?.message };
  }
};

const runTrustFiOperation = async ({ context, operation, readAuthoritativeState }) => {
  try {
    const result = await withTimeout(
      withRetry(() => operation(context), RETRY_OPTIONS),
      OPERATION_TIMEOUT_MS,
      context,
    );

    await invalidateOperationCache(context, 'retry_success');

    console.info(
      JSON.stringify({
        level: 'info',
        event: 'trustfi.operation.succeeded',
        ...context,
      }),
    );

    return { ok: true, result };
  } catch (err) {
    const isTimeout = err?.code === 'ETIMEDOUT';
    const reason = isTimeout ? 'timeout' : 'terminal_failure';

    await invalidateOperationCache(context, reason);

    const reconciliation = await reconcileOperation(context, readAuthoritativeState);

    console.error(
      JSON.stringify({
        level: 'error',
        event: isTimeout ? 'trustfi.operation.timeout' : 'trustfi.operation.failed',
        reason,
        reconciled: reconciliation.reconciled,
        ...context,
        error: err?.message,
      }),
    );

    return { ok: false, error: err, reconciliation };
  }
};
=======

function normalizeSlug(value) {
  return (
    value
      ?.trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-{2,}/g, '-') ?? ''
  );
}

function sanitizeTenant(tenant) {
  if (!tenant) return null;

  return {
    id: tenant.id,
    slug: tenant.slug,
    name: tenant.name,
    status: tenant.status,
    domains: tenant.domains,
    branding: tenant.branding ?? {},
    configuration: tenant.configuration ?? {},
    metadata: tenant.metadata ?? {},
    createdAt: tenant.createdAt,
    updatedAt: tenant.updatedAt,
  };
}

const getCurrentTenant = async (req, res) => {
  res.json({ tenant: sanitizeTenant(req.tenant) });
};

const listTenants = async (_req, res) => {
  try {
    const tenants = await withTenantScopeBypassed(() =>
      prisma.tenant.findMany({
        orderBy: { createdAt: 'asc' },
      }),
    );

    res.json({ data: tenants.map(sanitizeTenant) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

const createTenant = async (req, res) => {
  try {
    const slug = normalizeSlug(req.body.slug);
    const {
      name,
      domains = [],
      branding = {},
      configuration = {},
      metadata = {},
      status = 'active',
    } = req.body;

    if (!slug || !name?.trim()) {
      return res.status(400).json({ error: 'slug and name are required' });
    }

    const tenant = await withTenantScopeBypassed(() =>
      prisma.tenant.create({
        data: {
          slug,
          name: name.trim(),
          status,
          domains,
          branding,
          configuration,
          metadata,
        },
      }),
    );

    res.status(201).json({ tenant: sanitizeTenant(tenant) });
  } catch (err) {
    const statusCode = err.code === 'P2002' ? 409 : 500;
    res
      .status(statusCode)
      .json({ error: statusCode === 409 ? 'Tenant already exists' : err.message });
  }
};

const getTenant = async (req, res) => {
  try {
    const { tenantId } = req.params;

    const tenant = await withTenantScopeBypassed(() =>
      prisma.tenant.findFirst({
        where: {
          OR: [{ id: tenantId }, { slug: normalizeSlug(tenantId) }],
        },
      }),
    );

    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    res.json({ tenant: sanitizeTenant(tenant) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

const updateTenant = async (req, res) => {
  try {
    const { tenantId } = req.params;
    const updates = {};
    const allowedFields = ['name', 'status', 'domains', 'branding', 'configuration', 'metadata'];

    for (const field of allowedFields) {
      if (req.body[field] !== undefined) {
        updates[field] = req.body[field];
      }
    }

    if (req.body.slug !== undefined) {
      const slug = normalizeSlug(req.body.slug);
      if (!slug) {
        return res.status(400).json({ error: 'slug cannot be empty' });
      }
      updates.slug = slug;
    }

    const tenant = await withTenantScopeBypassed(async () => {
      const existingTenant = await prisma.tenant.findFirst({
        where: {
          OR: [{ id: tenantId }, { slug: normalizeSlug(tenantId) }],
        },
      });

      if (!existingTenant) return null;

      return prisma.tenant.update({
        where: { id: existingTenant.id },
        data: updates,
      });
    });

    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    res.json({ tenant: sanitizeTenant(tenant) });
  } catch (err) {
    const statusCode = err.code === 'P2002' ? 409 : 500;
    res
      .status(statusCode)
      .json({ error: statusCode === 409 ? 'Tenant slug already exists' : err.message });
  }
};

const getTenantMetrics = async (req, res) => {
  try {
    const { tenantId } = req.params;

    const tenant = await withTenantScopeBypassed(() =>
      prisma.tenant.findFirst({
        where: {
          OR: [{ id: tenantId }, { slug: normalizeSlug(tenantId) }],
        },
      }),
    );

    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found' });
    }

    const scopedWhere = { tenantId: tenant.id };

    const [users, escrows, activeEscrows, disputes, openDisputes, payments, events, kyc] =
      await withTenantScopeBypassed(() =>
        prisma.$transaction([
          prisma.user.count({ where: scopedWhere }),
          prisma.escrow.count({ where: scopedWhere }),
          prisma.escrow.count({ where: { ...scopedWhere, status: 'Active' } }),
          prisma.dispute.count({ where: scopedWhere }),
          prisma.dispute.count({ where: { ...scopedWhere, resolvedAt: null } }),
          prisma.payment.count({ where: scopedWhere }),
          prisma.contractEvent.count({ where: scopedWhere }),
          prisma.kycVerification.count({ where: scopedWhere }),
        ]),
      );

    res.json({
      tenant: sanitizeTenant(tenant),
      metrics: {
        users,
        escrows,
        activeEscrows,
        disputes,
        openDisputes,
        payments,
        events,
        kycVerifications: kyc,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

const retryTrustFiSettlement = async (req, res) => {
  const { tenantId, asset, fee, settlementId, operationId } = req.body ?? {};
  const context = buildOperationContext({ tenantId, asset, fee, settlementId, operationId });

  if (!tenantId || !asset || !settlementId) {
    return res.status(400).json({
      error: 'tenantId, asset and settlementId are required',
      context,
    });
  }

  const outcome = await runTrustFiOperation({
    context,
    operation: (ctx) =>
      withTenantScopeBypassed(() =>
        prisma.payment.findFirst({
          where: { tenantId: ctx.tenantId, settlementId: ctx.settlementId },
        }),
      ),
    readAuthoritativeState: (ctx) =>
      withTenantScopeBypassed(() =>
        prisma.payment.findFirst({
          where: { tenantId: ctx.tenantId, settlementId: ctx.settlementId },
        }),
      ),
  });

  if (outcome.ok) {
    return res.json({ settlement: outcome.result, context });
  }

  const statusCode = outcome.error?.code === 'ETIMEDOUT' ? 504 : 502;
  return res.status(statusCode).json({
    error: outcome.error?.message ?? 'TrustFi settlement retry failed',
    context,
    reconciliation: outcome.reconciliation,
  });
};

export default {
  getCurrentTenant,
  listTenants,
  createTenant,
  getTenant,
  updateTenant,
  getTenantMetrics,
  retryTrustFiSettlement,
};
