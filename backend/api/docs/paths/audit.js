/**
 * @openapi
 * /api/audit:
 *   get:
 *     tags: [Audit]
 *     summary: Search audit logs (admin only)
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: category
 *         in: query
 *         description: Filter by audit category
 *         schema:
 *           type: string
 *           example: "escrow"
 *       - name: action
 *         in: query
 *         description: Filter by action name
 *         schema:
 *           type: string
 *           example: "create"
 *       - name: actor
 *         in: query
 *         description: Filter by actor (user address or system)
 *         schema:
 *           type: string
 *       - name: resourceId
 *         in: query
 *         description: Filter by resource ID
 *         schema:
 *           type: string
 *       - name: from
 *         in: query
 *         description: ISO datetime — filter entries from this time
 *         schema:
 *           type: string
 *           format: date-time
 *           example: "2025-01-01T00:00:00Z"
 *       - name: to
 *         in: query
 *         description: ISO datetime — filter entries up to this time
 *         schema:
 *           type: string
 *           format: date-time
 *       - name: page
 *         in: query
 *         description: >-
 *           Page number for pagination (1-based). Must be an integer >= 1.
 *           Non-numeric values fall back to the default (1).
 *         schema:
 *           type: integer
 *           minimum: 1
 *           default: 1
 *       - name: limit
 *         in: query
 *         description: >-
 *           Maximum number of entries per page. Must be an integer between 1 and
 *           200. Values above the maximum are clamped to 200; non-numeric values
 *           fall back to the default (50).
 *         schema:
 *           type: integer
 *           minimum: 1
 *           maximum: 200
 *           default: 50
 *     x-reconciliation:
 *       description: >-
 *         Behavior of the audit search endpoint when used by the TrustFi balance
 *         reconciliation flow. Audit entries and errors retain asset, fee, tenant,
 *         and settlement identifiers together in metadata/resourceId context.
 *       retry:
 *         attempts: 3
 *         backoff: exponential
 *         circuitBreaker: fail-fast
 *       timeout:
 *         requestTimeoutSeconds: 30
 *         requestTimeoutResponse: 503 REQUEST_TIMEOUT
 *         downstreamTimeoutSeconds: 10
 *       inFlight:
 *         semantics: idempotent status correction
 *         pendingRule: PENDING only downgrades Completed to Processing
 *         auditLog: written per change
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
 *         description: >-
 *           Validation error for invalid page, limit, or date inputs. Uses the
 *           standard error envelope and retains asset, fee, tenant, and settlement
 *           identifiers together in metadata/resourceId context.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       503:
 *         description: >-
 *           Request timed out (REQUEST_TIMEOUT) after 30s, or a downstream
 *           dependency failed after retries were exhausted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *
 * /api/audit/export:
 *   get:
 *     tags: [Audit]
 *     summary: Export audit logs as CSV (admin only, max 10 000 rows)
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: category
 *         in: query
 *         schema:
 *           type: string
 *       - name: action
 *         in: query
 *         schema:
 *           type: string
 *       - name: actor
 *         in: query
 *         schema:
 *           type: string
 *       - name: resourceId
 *         in: query
 *         schema:
 *           type: string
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
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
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
 *         createdAt:
 *           type: string
 *           format: date-time
 */
