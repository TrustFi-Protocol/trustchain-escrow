/**
 * @openapi
 * /api/reputation/leaderboard:
 *   get:
 *     tags: [Reputation]
 *     summary: Top users by reputation score (paginated)
 *     description: >-
 *       Returns the leaderboard of users ranked by their on-chain reputation score. This endpoint has a stricter rate limit of 30 requests per minute.
 *
 *       Cache invalidation rules: leaderboard entries are cached per tenant and are invalidated on reputation event writes,
 *       on settlement completion (including multi-asset settlements), and on any tenant-scoped reputation update. Cached entries
 *       expire after CACHE_TTL_REPUTATION seconds even when no invalidation event is observed.
 *
 *       Retry, timeout, and reconciliation: in-flight reputation reads use a bounded timeout and are retried with backoff on
 *       transient dependency failures; if the cache cannot be refreshed, the last known consistent snapshot is served and a
 *       reconciliation pass is scheduled to re-derive scores from settled escrow events. In-flight reputation writes are
 *       idempotent per settlement identifier so retries never double-count a settlement.
 *
 *       Error responses preserve the existing error envelope and additionally carry correlated asset, fee, tenant, and
 *       settlement identifiers together so failures can be reconciled without silent data loss.
 *     parameters:
 *       - $ref: '#/components/parameters/Page'
 *       - $ref: '#/components/parameters/Limit'
 *     responses:
 *       200:
 *         description: Paginated leaderboard
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/PaginatedResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: array
 *                       items:
 *                         $ref: '#/components/schemas/ReputationRecord'
 *             example:
 *               data:
 *                 - address: "GABC...XYZ"
 *                   totalScore: 98.2
 *                   completedEscrows: 25
 *                   disputedEscrows: 0
 *                   disputesWon: 0
 *               page: 1
 *               limit: 20
 *               total: 150
 *               totalPages: 8
 *               hasNextPage: true
 *               hasPreviousPage: false
 *       429:
 *         $ref: '#/components/responses/TooManyRequests'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/reputation/{address}:
 *   get:
 *     tags: [Reputation]
 *     summary: Get the full reputation record for a Stellar address
 *     description: >-
 *       Returns the reputation record for a Stellar address, scoped to the requesting tenant.
 *
 *       Cache invalidation rules: the record is invalidated on reputation event writes, on settlement completion
 *       (preserving asset, fee, tenant, and settlement context), and on tenant-scoped updates to the address. Entries
 *       expire after CACHE_TTL_REPUTATION seconds regardless of invalidation events.
 *
 *       Retry, timeout, and reconciliation: in-flight reads use a bounded timeout with backoff retries on dependency
 *       failure; if the dependency remains unavailable, the last known consistent record is returned and a reconciliation
 *       job re-derives the score from settled escrow events. In-flight writes are idempotent per settlement identifier.
 *
 *       Error responses keep the existing error conventions and include correlated asset, fee, tenant, and settlement
 *       identifiers together for reconciliation.
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: Reputation record (returns default zeroed record if not found)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ReputationRecord'
 *             example:
 *               address: "GABC...XYZ"
 *               totalScore: 95.5
 *               completedEscrows: 12
 *               disputedEscrows: 1
 *               disputesWon: 1
 *               updatedAt: "2025-03-01T00:00:00Z"
 *       400:
 *         description: >-
 *           Invalid Stellar address. The error payload follows the existing error conventions and carries the correlated
 *           asset, fee, tenant, and settlement identifiers together when available.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       429:
 *         $ref: '#/components/responses/TooManyRequests'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * Regression check: the generated OpenAPI spec must contain the documented cache invalidation rules
 * (reputation event writes, settlement completion, tenant-scoped updates, CACHE_TTL_REPUTATION) and the
 * retry/timeout/reconciliation and correlated identifier notes for both reputation operations.
 */
