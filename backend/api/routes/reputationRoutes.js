import express from 'express';
import reputationController from '../controllers/reputationController.js';
import { cacheResponse, TTL } from '../middleware/cache.js';
import { reputationSearchRateLimit } from '../../middleware/rateLimit.js';
import { createRedisSlidingWindowRateLimiter } from '../middleware/slidingRateLimiter.js';

const router = express.Router();

/**
 * Cache invalidation rules (response cache, see ../middleware/cache.js)
 *
 * Cached routes
 *   GET /leaderboard   TTL.LEADERBOARD  (CACHE_TTL_LEADERBOARD, default 300s)
 *                      tags: `reputation:leaderboard`
 *   GET /:address      TTL.REPUTATION   (CACHE_TTL_REPUTATION, default 60s)
 *                      tags: `reputation`, `reputation:<address>`
 *   GET /search is NOT cached (rate limited, always served live).
 *
 * Keys and tenancy
 *   - Key: `t:<tenantSlug|_global>:http:GET:<path>[:<sha256(sorted query)[0..16]>]`,
 *     so tenants never share entries and each query-string variant is its own entry.
 *   - Tags are prefixed `t:<tenantId>:` when the request has a tenant, so invalidating a
 *     tag for one tenant never evicts another tenant's entries.
 *
 * When entries are invalidated
 *   1. TTL expiry: every entry expires on its own TTL (1s–86400s, validated at startup).
 *      This is the only automatic path; POST /admin/recalculate does not touch the cache,
 *      so recalculated scores become visible when the entry expires.
 *   2. Admin flush: `DELETE /api/admin/cache` (MFA required) with `{ tag }` or `{ prefix }`
 *      invalidates a scope; with no body it invalidates `reputation` and
 *      `reputation:leaderboard` along with the other top-level tags.
 *   3. Targeted: invalidate `reputation:<address>` for one address, `reputation:leaderboard`
 *      for rankings, or `reputation` for every address entry.
 *
 * Failure and retry behavior
 *   - If the cache backend is unavailable the middleware logs `cache_backend_unavailable`
 *     (no keys or values) and the request falls through to the controller.
 *   - Concurrent misses for the same tenant-scoped key are coalesced, so retries right
 *     after an invalidation share one origin lookup.
 */
const leaderboardRateLimit = createRedisSlidingWindowRateLimiter({
  prefix: 'reputation-leaderboard',
  max: Number(process.env.REPUTATION_LEADERBOARD_RATE_LIMIT_PER_MINUTE || 30),
  windowMs: 60_000,
  message: 'Too many leaderboard requests, please try again later.',
});

/**
 * @route  GET /api/reputation/search?q=<prefix>
 * ES-backed address autocomplete + full-text search. Prisma fallback on outage.
 */
router.get('/search', reputationSearchRateLimit, reputationController.search);

/**
 * @route  GET /api/reputation/leaderboard
 */
router.get(
  '/leaderboard',
  leaderboardRateLimit,
  cacheResponse({ ttl: TTL.LEADERBOARD, tags: ['reputation:leaderboard'] }),
  reputationController.getLeaderboard,
);

/**
 * @route  POST /api/reputation/admin/recalculate
 * Admin-only: recompute all scores from event history
 */
router.post('/admin/recalculate', reputationController.recalculate);

/**
 * @route  GET /api/reputation/:address
 */
router.get(
  '/:address',
  cacheResponse({
    ttl: TTL.REPUTATION,
    tags: (req) => ['reputation', `reputation:${req.params.address}`],
  }),
  reputationController.getReputation,
);

export default router;
