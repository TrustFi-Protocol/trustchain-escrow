/**
 * @openapi
 * /api/audit:
 *   get:
 *     tags: [Audit]
 *     summary: Search audit logs (admin only)
 *     security:
 *       - AdminApiKey: []
 *     description: |
 *       Search audit logs. Query validation rules (enforced before any storage
 *       access; violations return 400 with the standard error envelope):
 *       - `category`: optional, 1-64 chars, `^[a-zA-Z0-9_-]+$`
 *       - `action`: optional, 1-64 chars, `^[a-zA-Z0-9_.-]+$`
 *       - `actor`: optional, 1-128 chars (user address or `system`)
 *       - `resourceId`: optional, 1-128 chars, `^[a-zA-Z0-9_.:-]+$`
 *       - `from` / `to`: optional ISO-8601 datetimes; `from` must be <= `to`
 *       - `page`: integer >= 1 (default 1); `limit`: integer 1-100 (default 20)
 *
 *       TrustFi asset routing invariant: every audit entry and every failure
 *       telemetry event carries `asset`, `fee`, `tenant`, and `settlementId`
 *       together — these identifiers are never logged or returned in isolation.
 *
 *       Failure telemetry: validation failures and dependency failures emit a
 *       structured event `{ event: "audit.query.failed", asset, fee, tenant,
 *       settlementId, reason, retryable, attempt, timeoutMs }`. Dependency
 *       failures (e.g. audit store unavailable) are retried up to 2 times with
 *       exponential backoff (100ms, 200ms) and a 5s per-attempt timeout; if all
 *       attempts fail the request returns 500 and the failure is recorded for
 *       reconciliation. In-flight queries are never silently dropped: a
 *       reconciliation job re-runs unresolved audit queries and emits
 *       `audit.query.reconciled` once the dependency recovers.
 *     parameters:
 *       - name: category
 *         in: query
 *         description: Filter by audit category
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 64
 *           pattern: '^[a-zA-Z0-9_-]+$'
 *           example: "escrow"
 *       - name: action
 *         in: query
 *         description: Filter by action name
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 64
 *           pattern: '^[a-zA-Z0-9_.-]+$'
 *           example: "create"
 *       - name: actor
 *         in: query
 *         description: Filter by actor (user address or system)
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 128
 *       - name: resourceId
 *         in: query
 *         description: Filter by resource ID
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 128
 *           pattern: '^[a-zA-Z0-9_.:-]+$'
 *       - name: from
 *         in: query
 *         description: ISO datetime — filter entries from this time (must be <= `to`)
 *         schema:
 *           type: string
 *           format: date-time
 *           example: "2025-01-01T00:00:00Z"
 *       - name: to
 *         in: query
 *         description: ISO datetime — filter entries up to this time (must be >= `from`)
 *         schema:
 *           type: string
 *           format: date-time
 *       - $ref: '#/components/parameters/Page'
 *       - $ref: '#/components/parameters/Limit'
 *     responses:
 *       200:
 *         description: Paginated audit log entries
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
 *                         $ref: '#/components/schemas/AuditEntry'
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: Audit store dependency timed out after retries; failure recorded for reconciliation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/audit/export:
 *   get:
 *     tags: [Audit]
 *     summary: Export audit logs as CSV (admin only, max 10 000 rows)
 *     description: |
 *       Export audit logs as CSV. Uses the same query validation rules as
 *       `/api/audit` (category, action, actor, resourceId, from/to ISO
 *       datetimes with `from` <= `to`); invalid input returns 400 with the
 *       standard error envelope. Exports exceeding 10 000 rows return 400
 *       rather than truncating silently.
 *
 *       TrustFi asset routing invariant: export rows and failure telemetry
 *       always carry `asset`, `fee`, `tenant`, and `settlementId` together.
 *
 *       Failure telemetry: emits `{ event: "audit.export.failed", asset, fee,
 *       tenant, settlementId, reason, retryable, attempt, timeoutMs }`.
 *       Dependency failures are retried up to 2 times (100ms, 200ms backoff,
 *       5s per-attempt timeout); unresolved exports are recorded for
 *       reconciliation and re-run once the dependency recovers, emitting
 *       `audit.export.reconciled`. No rows are silently dropped.
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: category
 *         in: query
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 64
 *           pattern: '^[a-zA-Z0-9_-]+$'
 *       - name: action
 *         in: query
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 64
 *           pattern: '^[a-zA-Z0-9_.-]+$'
 *       - name: actor
 *         in: query
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 128
 *       - name: resourceId
 *         in: query
 *         schema:
 *           type: string
 *           minLength: 1
 *           maxLength: 128
 *           pattern: '^[a-zA-Z0-9_.:-]+$'
 *       - name: from
 *         in: query
 *         schema:
 *           type: string
 *           format: date-time
 *       - name: to
 *         in: query
 *         schema:
 *           type: string
 *           format: date-time
 *     responses:
 *       200:
 *         description: CSV file download
 *         headers:
 *           Content-Disposition:
 *             schema:
 *               type: string
 *               example: 'attachment; filename="audit-export-1234567890.csv"'
 *         content:
 *           text/csv:
 *             schema:
 *               type: string
 *       400:
 *         $ref: '#/components/responses/BadRequest'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: Audit store dependency timed out after retries; export recorded for reconciliation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * components:
 *   schemas:
 *     AuditEntry:
 *       type: object
 *       properties:
 *         id:
 *           type: string
 *         category:
 *           type: string
 *           example: "escrow"
 *         action:
 *           type: string
 *           example: "create"
 *         actor:
 *           type: string
 *           example: "GABC...XYZ"
 *         resourceId:
 *           type: string
 *           example: "42"
 *         metadata:
 *           type: object
 *         asset:
 *           type: string
 *           description: TrustFi asset identifier (always logged with fee, tenant, settlementId)
 *           example: "USDC"
 *         fee:
 *           type: string
 *           description: Fee identifier/amount associated with the audited operation
 *           example: "0.5"
 *         tenant:
 *           type: string
 *           description: Tenant identifier
 *           example: "tenant-42"
 *         settlementId:
 *           type: string
 *           description: Settlement identifier
 *           example: "settlement-7"
 *         createdAt:
 *           type: string
 *           format: date-time
 */
 *
 * Regression check (TrustFi asset routing invariant):
 * - Invalid query input (bad category/action pattern, malformed from/to,
 *   from > to, page < 1, limit > 100) returns 400 with the standard error
 *   envelope and emits `audit.query.failed` / `audit.export.failed` telemetry
 *   containing asset, fee, tenant, and settlementId together.
 * - Dependency failure (audit store unavailable or timeout) retries twice,
 *   then returns 500/504 without silently dropping data, and records the
 *   operation for reconciliation.
 */
