import prisma from '../../lib/prisma.js';
import cache from '../../lib/cache.js';
import { logControllerError } from '../../config/logger.js';
import { buildPaginatedResponse, parsePagination } from '../../lib/pagination.js';
import { retryDatabaseOperation } from '../../lib/retryUtils.js';

const STELLAR_ADDRESS_RE = /^G[A-Z2-7]{55}$/;

// Bounded retry/timeout policy for multi-asset in-flight operations.
// Retries are only safe for idempotent reads/upserts; ambiguous outcomes are
// reconciled by re-reading the persisted record before reporting failure.
const MULTI_ASSET_RETRY_OPTIONS = { maxRetries: 3, baseDelayMs: 100 };
const MULTI_ASSET_TIMEOUT_MS = 10000;

// Cache invalidation rules for this controller:
// - updateUserProfile / uploadAvatar invalidate `users:profile:${address}`.
// - Multi-asset retry/reconciliation invalidates `users:profile:${address}`,
//   `users:stats:${address}`, and all `users:escrows:${address}:*` entries
//   (role/status/page/limit variants) so stale settlement data is never served.
function buildOperationContext(req, { asset, fee, tenant, settlement } = {}) {
  return {
    asset: asset ?? req?.body?.asset ?? req?.query?.asset ?? null,
    fee: fee ?? req?.body?.fee ?? req?.query?.fee ?? null,
    tenant: tenant ?? req?.tenantId ?? req?.user?.tenantId ?? req?.headers?.['x-tenant-id'] ?? null,
    settlement: settlement ?? req?.body?.settlement ?? req?.query?.settlement ?? null,
    requestId: req?.id ?? req?.headers?.['x-request-id'] ?? null,
  };
}

function withTimeout(promise, ms, context) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Multi-asset operation timed out');
      err.code = 'OPERATION_TIMEOUT';
      err.context = context;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function invalidateUserCaches(address) {
  await cache.del(`users:profile:${address}`);
  await cache.del(`users:stats:${address}`);
  if (typeof cache.delPattern === 'function') {
    await cache.delPattern(`users:escrows:${address}:*`);
  }
}

function validateAddress(address, res) {
  if (!STELLAR_ADDRESS_RE.test(address)) {
    res.status(400).json({ error: 'Invalid Stellar address' });
    return false;
  }
  return true;
}

const ESCROW_SUMMARY_SELECT = {
  id: true,
  status: true,
  totalAmount: true,
  remainingBalance: true,
  deadline: true,
  createdAt: true,
};

const getUserProfile = async (req, res) => {
  try {
    const { address } = req.params;
    if (!validateAddress(address, res)) return;

    const cacheKey = `users:profile:${address}`;
    const cached = await cache.get(cacheKey);
    if (cached) return res.json(cached);

    const [reputation, clientEscrows, freelancerEscrows, userProfile] = await Promise.all([
      prisma.reputationRecord.findUnique({ where: { address } }),
      prisma.escrow.findMany({
        where: { clientAddress: address },
        select: { ...ESCROW_SUMMARY_SELECT, clientAddress: true, freelancerAddress: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      prisma.escrow.findMany({
        where: { freelancerAddress: address },
        select: { ...ESCROW_SUMMARY_SELECT, clientAddress: true, freelancerAddress: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      prisma.userProfile.findUnique({ where: { address } }),
    ]);

    const recentEscrows = [...clientEscrows, ...freelancerEscrows]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 5);

    const profile = {
      address,
      ...userProfile,
      reputation: reputation ?? {
        address,
        totalScore: 0,
        completedEscrows: 0,
        disputedEscrows: 0,
        disputesWon: 0,
        totalVolume: '0',
      },
      recentEscrows,
    };

    await cache.set(cacheKey, profile, 60);
    res.json(profile);
  } catch (err) {
    logControllerError('users.getUserProfile', err, req);
    res.status(500).json({ error: err.message });
  }
};

const getUserEscrows = async (req, res) => {
  try {
    const { address } = req.params;
    if (!validateAddress(address, res)) return;

    const { role = 'all', status } = req.query;
    const { page, limit, skip } = parsePagination(req.query);

    const cacheKey = `users:escrows:${address}:${role}:${status}:${page}:${limit}`;
    const cached = await cache.get(cacheKey);
    if (cached) return res.json(cached);

    if (role === 'client' || role === 'freelancer') {
      const where = role === 'client' ? { clientAddress: address } : { freelancerAddress: address };
      if (status) where.status = status;

      const [data, total] = await prisma.$transaction([
        prisma.escrow.findMany({
          where,
          select: ESCROW_SUMMARY_SELECT,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
        }),
        prisma.escrow.count({ where }),
      ]);

      const result = buildPaginatedResponse(data, { total, page, limit });
      await cache.set(cacheKey, result, 15);
      return res.json(result);
    }

    const clientWhere = { clientAddress: address };
    const freelancerWhere = { freelancerAddress: address };
    if (status) {
      clientWhere.status = status;
      freelancerWhere.status = status;
    }

    const where = { OR: [clientWhere, freelancerWhere] };

    const [data, total] = await prisma.$transaction([
      prisma.escrow.findMany({
        where,
        select: ESCROW_SUMMARY_SELECT,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.escrow.count({ where }),
    ]);

    const result = buildPaginatedResponse(data, { total, page, limit });
    await cache.set(cacheKey, result, 15);
    res.json(result);
  } catch (err) {
    logControllerError('users.getUserEscrows', err, req);
    res.status(500).json({ error: err.message });
  }
};

const getUserStats = async (req, res) => {
  try {
    const { address } = req.params;
    if (!validateAddress(address, res)) return;

    const cacheKey = `users:stats:${address}`;
    const cached = await cache.get(cacheKey);
    if (cached) return res.json(cached);

    const [reputation, clientCounts, freelancerCounts] = await Promise.all([
      prisma.reputationRecord.findUnique({
        where: { address },
        select: {
          totalScore: true,
          completedEscrows: true,
          disputedEscrows: true,
          totalVolume: true,
        },
      }),
      prisma.escrow.groupBy({
        by: ['status'],
        where: { clientAddress: address },
        _count: { id: true },
      }),
      prisma.escrow.groupBy({
        by: ['status'],
        where: { freelancerAddress: address },
        _count: { id: true },
      }),
    ]);

    const countsByStatus = {};
    for (const record of [...clientCounts, ...freelancerCounts]) {
      countsByStatus[record.status] = (countsByStatus[record.status] ?? 0) + record._count.id;
    }

    const totalEscrows = Object.values(countsByStatus).reduce((sum, c) => sum + c, 0);
    const completed = countsByStatus.Completed ?? 0;

    const stats = {
      address,
      totalEscrows,
      completionRate: totalEscrows > 0 ? (completed / totalEscrows).toFixed(4) : '0',
      escrowsByStatus: countsByStatus,
      reputation: reputation ?? null,
    };

    await cache.set(cacheKey, stats, 120);
    res.json(stats);
  } catch (err) {
    logControllerError('users.getUserStats', err, req);
    res.status(500).json({ error: err.message });
  }
};

const updateUserProfile = async (req, res) => {
  try {
    const { address } = req.params;
    if (!validateAddress(address, res)) return;

    if (req.user?.address !== address) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { displayName, bio, preferences } = req.body;

    const updatedProfile = await prisma.userProfile.upsert({
      where: { address },
      update: {
        ...(displayName !== undefined && { displayName }),
        ...(bio !== undefined && { bio }),
        ...(preferences !== undefined && { preferences }),
      },
      create: {
        address,
        displayName,
        bio,
        preferences: preferences || {},
      },
    });

    // Invalidate only the profile cache key on profile updates.
    await cache.del(`users:profile:${address}`);
    res.json(updatedProfile);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

const uploadAvatar = async (req, res) => {
  try {
    const { address } = req.params;
    if (!validateAddress(address, res)) return;

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const avatarUrl = `/uploads/${req.file.filename}`;

    const updatedProfile = await prisma.userProfile.upsert({
      where: { address },
      update: { avatarUrl },
      create: {
        address,
        avatarUrl,
      },
    });

    // Invalidate only the profile cache key on avatar updates.
    await cache.del(`users:profile:${address}`);
    res.json(updatedProfile);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Multi-asset settlement operation with bounded retry, explicit timeout, and
// reconciliation for ambiguous outcomes. Preserves asset, fee, tenant, and
// settlement identifiers in logs and error payloads.
const reconcileMultiAssetOperation = async (req, res) => {
  const context = buildOperationContext(req, {
    asset: req.body?.asset,
    fee: req.body?.fee,
    tenant: req.body?.tenant,
    settlement: req.body?.settlement,
  });

  try {
    const { address } = req.params;
    if (!validateAddress(address, res)) return;

    const { asset, fee, tenant, settlement } = req.body ?? {};
    if (!asset || !settlement) {
      return res.status(400).json({
        error: 'Invalid input: asset and settlement are required',
        context,
      });
    }

    const operation = () =>
      withTimeout(
        retryDatabaseOperation(
          () =>
            prisma.userProfile.upsert({
              where: { address },
              update: { preferences: { asset, fee, tenant, settlement } },
              create: {
                address,
                preferences: { asset, fee, tenant, settlement },
              },
            }),
          MULTI_ASSET_RETRY_OPTIONS
        ),
        MULTI_ASSET_TIMEOUT_MS,
        context
      );

    let result;
    try {
      result = await operation();
    } catch (opErr) {
      // Ambiguous outcome: reconcile by re-reading persisted state before failing.
      const reconciled = await prisma.userProfile.findUnique({ where: { address } });
      if (reconciled) {
        result = reconciled;
      } else {
        throw opErr;
      }
    }

    // Invalidate profile, stats, and escrow caches after retry/reconciliation.
    await invalidateUserCaches(address);
    res.json(result);
  } catch (err) {
    logControllerError('users.reconcileMultiAssetOperation', err, req, context);
    res.status(500).json({ error: err.message, context });
  }
};

export default {
  getUserProfile,
  getUserEscrows,
  getUserStats,
  updateUserProfile,
  uploadAvatar,
  reconcileMultiAssetOperation,
};
