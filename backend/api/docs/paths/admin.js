/**
 * @openapi
 * /api/admin/stats:
 *   get:
 *     tags: [Admin]
 *     summary: Platform-wide statistics
 *     security:
 *       - AdminApiKey: []
 *     responses:
 *       200:
 *         description: Platform stats
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 totalEscrows:
 *                   type: integer
 *                 totalUsers:
 *                   type: integer
 *                 totalDisputes:
 *                   type: integer
 *                 activeEscrows:
 *                   type: integer
 *                 totalVolume:
 *                   type: string
 *                   description: Total escrow volume in stroops
 *             example:
 *               totalEscrows: 500
 *               totalUsers: 320
 *               totalDisputes: 12
 *               activeEscrows: 45
 *               totalVolume: "50000000000"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/users:
 *   get:
 *     tags: [Admin]
 *     summary: List all users with pagination and search
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: search
 *         in: query
 *         description: Search by address or email
 *         schema:
 *           type: string
 *       - $ref: '#/components/parameters/Page'
 *       - $ref: '#/components/parameters/Limit'
 *     responses:
 *       200:
 *         description: Paginated user list
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaginatedResponse'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/users/{address}:
 *   get:
 *     tags: [Admin]
 *     summary: Get detailed profile for a single user
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: Detailed user profile
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/users/{address}/suspend:
 *   post:
 *     tags: [Admin]
 *     summary: Suspend a user
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 example: "Violation of terms of service"
 *     responses:
 *       200:
 *         description: User suspended
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/users/{address}/ban:
 *   post:
 *     tags: [Admin]
 *     summary: Permanently ban a user
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 example: "Fraudulent activity"
 *     responses:
 *       200:
 *         description: User banned
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/disputes:
 *   get:
 *     tags: [Admin]
 *     summary: List all disputes with pagination
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: resolved
 *         in: query
 *         description: Filter by resolution status
 *         schema:
 *           type: boolean
 *       - $ref: '#/components/parameters/Page'
 *       - $ref: '#/components/parameters/Limit'
 *     responses:
 *       200:
 *         description: Paginated dispute list
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaginatedResponse'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/disputes/{id}/resolve:
 *   post:
 *     tags: [Admin]
 *     summary: Resolve an open dispute
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: id
 *         in: path
 *         required: true
 *         description: Dispute (escrow) ID
 *         schema:
 *           type: integer
 *           example: 5
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [clientAmount, freelancerAmount]
 *             properties:
 *               clientAmount:
 *                 type: string
 *                 description: Amount to release to client (in stroops)
 *                 example: "1000000000"
 *               freelancerAmount:
 *                 type: string
 *                 description: Amount to release to freelancer (in stroops)
 *                 example: "1000000000"
 *               notes:
 *                 type: string
 *                 example: "Split equally due to partial delivery"
 *     responses:
 *       200:
 *         description: Dispute resolved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/settings:
 *   get:
 *     tags: [Admin]
 *     summary: Read current platform settings
 *     security:
 *       - AdminApiKey: []
 *     responses:
 *       200:
 *         description: Platform settings
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 platformFeePercent:
 *                   type: number
 *                   example: 2.5
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *   patch:
 *     tags: [Admin]
 *     summary: Update platform settings
 *     security:
 *       - AdminApiKey: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               platformFeePercent:
 *                 type: number
 *                 minimum: 0
 *                 maximum: 100
 *                 example: 2.5
 *     responses:
 *       200:
 *         description: Settings updated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 platformFeePercent:
 *                   type: number
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/audit-logs:
 *   get:
 *     tags: [Admin]
 *     summary: Paginated audit log of all admin actions
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - $ref: '#/components/parameters/Page'
 *       - $ref: '#/components/parameters/Limit'
 *     responses:
 *       200:
 *         description: Paginated admin audit log
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaginatedResponse'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/admin/trustfi/recovery:
 *   post:
 *     tags: [Admin]
 *     summary: Recover an in-flight TrustFi settlement operation
 *     description: >
 *       Operator recovery path for a TrustFi multi-asset settlement operation whose
 *       outcome is unknown (for example after a dependency failure or timeout).
 *       The request is idempotent: callers must supply an `Idempotency-Key` header and
 *       may safely retry the same key within the 15 minute retry window using
 *       exponential backoff (1s, 2s, 4s, 8s, capped at 30s). Retrying with the same key
 *       returns the original result instead of re-executing the settlement.
 *
 *       If the operation is still in flight, the endpoint responds with 409 and the
 *       operation status; operators should poll `GET /api/admin/trustfi/recovery/{operationId}`
 *       (or re-submit with the same idempotency key) until a terminal state is reached.
 *       Operations that remain unresolved after the 60 second timeout are marked
 *       `reconciliation_required` and must be reconciled before any further settlement
 *       attempt; reconciliation never silently drops or loses asset, fee, tenant or
 *       settlement data.
 *
 *       Every error response uses the standard error envelope and keeps the asset,
 *       fee, tenant and settlement identifiers together in the error payload and in the
 *       correlated log context (`assetId`, `feeId`, `tenantId`, `settlementId`).
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: Idempotency-Key
 *         in: header
 *         required: true
 *         description: >
 *           Client-generated key identifying this recovery attempt. Reusing the key
 *           within the retry window is safe and returns the original outcome.
 *         schema:
 *           type: string
 *           example: "recovery-7f3c2a9e-1b2d-4c5e-9f10-aa11bb22cc33"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [settlementId, tenantId, assetId, feeId, operationId]
 *             properties:
 *               settlementId:
 *                 type: string
 *                 description: Settlement identifier for the in-flight operation
 *                 example: "stl_01HZY3K9"
 *               tenantId:
 *                 type: string
 *                 description: Tenant that owns the settlement
 *                 example: "tenant_acme"
 *               assetId:
 *                 type: string
 *                 description: Asset identifier (issuer:code) involved in the settlement
 *                 example: "GABC...XYZ:USDC"
 *               feeId:
 *                 type: string
 *                 description: Fee record identifier associated with the settlement
 *                 example: "fee_01HZY3K9"
 *               operationId:
 *                 type: string
 *                 description: In-flight operation identifier to recover
 *                 example: "op_01HZY3K9"
 *               reconciliationMode:
 *                 type: string
 *                 enum: [status_check, reconcile]
 *                 default: status_check
 *                 description: >
 *                   `status_check` reports the current state of the operation;
 *                   `reconcile` attempts to resolve an operation whose outcome is unknown.
 *     responses:
 *       200:
 *         description: Recovery status or reconciled operation
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 status:
 *                   type: string
 *                   enum: [pending, in_flight, completed, failed, reconciliation_required]
 *                 settlementId:
 *                   type: string
 *                 tenantId:
 *                   type: string
 *                 assetId:
 *                   type: string
 *                 feeId:
 *                   type: string
 *                 operationId:
 *                   type: string
 *             example:
 *               success: true
 *               status: reconciliation_required
 *               settlementId: "stl_01HZY3K9"
 *               tenantId: "tenant_acme"
 *               assetId: "GABC...XYZ:USDC"
 *               feeId: "fee_01HZY3K9"
 *               operationId: "op_01HZY3K9"
 *       400:
 *         description: >
 *           Invalid input (missing or malformed identifiers, missing Idempotency-Key).
 *           No settlement state is mutated and no data is dropped.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "INVALID_INPUT"
 *                 message: "Missing required recovery identifiers"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: >
 *           Settlement or in-flight operation not found for the given tenant.
 *           Identifiers are echoed in the error envelope for correlation.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "NOT_FOUND"
 *                 message: "In-flight operation not found"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *       409:
 *         description: >
 *           Operation is already in flight or a conflicting recovery is running.
 *           Poll the operation status or retry with the same Idempotency-Key after
 *           the backoff window; do not start a parallel settlement.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "OPERATION_IN_FLIGHT"
 *                 message: "Recovery operation is already in flight"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *                   retryAfterSeconds: 2
 *       422:
 *         description: >
 *           Operation cannot be reconciled in its current state (for example the
 *           settlement is already terminal or the fee record does not match).
 *           No data is dropped; the operation remains available for inspection.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "UNPROCESSABLE_OPERATION"
 *                 message: "Operation cannot be reconciled in its current state"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       502:
 *         description: >
 *           Upstream settlement dependency failed. The operation is preserved as
 *           `reconciliation_required`; retry with the same Idempotency-Key using
 *           exponential backoff. No asset, fee, tenant or settlement data is lost.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "DEPENDENCY_FAILURE"
 *                 message: "Settlement dependency unavailable"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *                   retryable: true
 *       503:
 *         description: >
 *           Recovery service temporarily unavailable. Safe to retry with the same
 *           Idempotency-Key after the backoff window; the in-flight operation is
 *           retained for reconciliation.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "SERVICE_UNAVAILABLE"
 *                 message: "Recovery service temporarily unavailable"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *                   retryable: true
 *       504:
 *         description: >
 *           Recovery timed out after 60 seconds. The operation is marked
 *           `reconciliation_required`; check status and reconcile before retrying
 *           settlement. No data is silently dropped.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "RECOVERY_TIMEOUT"
 *                 message: "Recovery operation timed out"
 *                 details:
 *                   settlementId: "stl_01HZY3K9"
 *                   tenantId: "tenant_acme"
 *                   assetId: "GABC...XYZ:USDC"
 *                   feeId: "fee_01HZY3K9"
 *                   operationId: "op_01HZY3K9"
 *                   timeoutSeconds: 60
 *
 * /api/admin/trustfi/recovery/{operationId}:
 *   get:
 *     tags: [Admin]
 *     summary: Check status of an in-flight TrustFi recovery operation
 *     description: >
 *       Returns the current state of a recovery operation so operators can decide
 *       whether to retry or reconcile. Identifiers (`assetId`, `feeId`, `tenantId`,
 *       `settlementId`) are returned together for correlation with logs.
 *     security:
 *       - AdminApiKey: []
 *     parameters:
 *       - name: operationId
 *         in: path
 *         required: true
 *         description: In-flight operation identifier
 *         schema:
 *           type: string
 *           example: "op_01HZY3K9"
 *     responses:
 *       200:
 *         description: Current recovery operation status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 status:
 *                   type: string
 *                   enum: [pending, in_flight, completed, failed, reconciliation_required]
 *                 settlementId:
 *                   type: string
 *                 tenantId:
 *                   type: string
 *                 assetId:
 *                   type: string
 *                 feeId:
 *                   type: string
 *                 operationId:
 *                   type: string
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       403:
 *         $ref: '#/components/responses/Forbidden'
 *       404:
 *         description: Recovery operation not found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error:
 *                 code: "NOT_FOUND"
 *                 message: "Recovery operation not found"
 *                 details:
 *                   operationId: "op_01HZY3K9"
 *       500:
 *         $ref: '#/components/responses/InternalError'
 */
