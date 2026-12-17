/**
 * @openapi
 * /api/users/{address}:
 *   get:
 *     tags: [Users]
 *     summary: Get user profile (reputation + recent escrows)
 *     description: |
 *       Returns the user's reputation record and recent escrows.
 *
 *       **Dependency timeout path:** When a downstream dependency (database,
 *       Stellar/Horizon, or settlement service) times out, the request is
 *       aborted after the configured timeout and the in-flight operation is
 *       retried with bounded backoff (max 2 retries, idempotent reads only).
 *       Structured metrics are emitted with asset, fee, tenant, and settlement
 *       identifiers kept together as labels:
 *       - `http_request_timeouts_total{route,method,dependency,asset,fee,tenant,settlement}`
 *       - `errors_total{route,method,code,asset,fee,tenant,settlement}`
 *
 *       If retries are exhausted, a `504` (or `500` for unexpected failures) is
 *       returned using the standard error envelope, including the contextual
 *       identifiers (`asset`, `fee`, `tenant`, `settlement`) together so the
 *       operation can be reconciled without silent data loss. No partial
 *       profile data is returned on timeout.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: User profile
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 address:
 *                   type: string
 *                   example: "GABC...XYZ"
 *                 reputation:
 *                   $ref: '#/components/schemas/ReputationRecord'
 *                 recentEscrows:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Escrow'
 *             example:
 *               address: "GABC...XYZ"
 *               reputation:
 *                 totalScore: 95.5
 *                 completedEscrows: 12
 *                 disputedEscrows: 1
 *                 disputesWon: 1
 *               recentEscrows: []
 *       400:
 *         description: Invalid Stellar address
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error: "Invalid Stellar address"
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: |
 *           Dependency timeout after bounded retries. The standard error
 *           envelope is returned with `asset`, `fee`, `tenant`, and
 *           `settlement` identifiers together for reconciliation; no partial
 *           data is returned.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               error: "Dependency timeout"
 *               code: "DEPENDENCY_TIMEOUT"
 *               asset: "USDC"
 *               fee: "100"
 *               tenant: "tenant-1"
 *               settlement: "settlement-1"
 *
 * /api/users/{address}/escrows:
 *   get:
 *     tags: [Users]
 *     summary: List escrows for a user (paginated)
 *     description: |
 *       Lists escrows for the user with pagination and optional role/status
 *       filters.
 *
 *       **Dependency timeout path:** Downstream reads are bounded by the
 *       configured timeout and retried (max 2 retries, idempotent reads only).
 *       Timeouts emit `http_request_timeouts_total` and `errors_total` with
 *       `asset`, `fee`, `tenant`, and `settlement` labels kept together. On
 *       exhausted retries a `504` is returned using the standard error envelope
 *       with those identifiers included; no partial page is returned and no
 *       data is silently dropped.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *       - name: role
 *         in: query
 *         description: Filter by user role in the escrow
 *         schema:
 *           type: string
 *           enum: [client, freelancer, all]
 *           default: all
 *       - name: status
 *         in: query
 *         description: Filter by escrow status
 *         schema:
 *           type: string
 *           enum: [Active, Completed, Disputed, Cancelled]
 *       - $ref: '#/components/parameters/Page'
 *       - $ref: '#/components/parameters/Limit'
 *     responses:
 *       200:
 *         description: Paginated escrow list for the user
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/PaginatedResponse'
 *       400:
 *         description: Invalid Stellar address
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: |
 *           Dependency timeout after bounded retries. Standard error envelope
 *           with `asset`, `fee`, `tenant`, and `settlement` identifiers
 *           together; no partial data is returned.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /api/users/{address}/stats:
 *   get:
 *     tags: [Users]
 *     summary: Get aggregated stats for a user
 *     description: |
 *       Returns aggregated escrow statistics for the user.
 *
 *       **Dependency timeout path:** Aggregation reads are bounded by the
 *       configured timeout and retried (max 2 retries, idempotent reads only).
 *       Timeouts emit `http_request_timeouts_total` and `errors_total` with
 *       `asset`, `fee`, `tenant`, and `settlement` labels kept together. On
 *       exhausted retries a `504` is returned using the standard error envelope
 *       with those identifiers included; no partial statistics are returned.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: User statistics
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 total_volume:
 *                   type: string
 *                   description: Total escrow volume in stroops
 *                   example: "10000000000"
 *                 completion_rate:
 *                   type: number
 *                   format: float
 *                   description: Percentage of escrows completed (0–100)
 *                   example: 91.7
 *                 avg_milestone_approval_time_hours:
 *                   type: number
 *                   format: float
 *                   description: Average hours from milestone submission to approval
 *                   example: 24.5
 *       400:
 *         description: Invalid Stellar address
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: |
 *           Dependency timeout after bounded retries. Standard error envelope
 *           with `asset`, `fee`, `tenant`, and `settlement` identifiers
 *           together; no partial data is returned.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /api/users/{address}/export:
 *   get:
 *     tags: [Users]
 *     summary: Export all user data as JSON
 *     description: |
 *       Exports all user data as a JSON document.
 *
 *       **Dependency timeout path:** Export reads are bounded by the configured
 *       timeout and retried (max 2 retries, idempotent reads only). Timeouts
 *       emit `http_request_timeouts_total` and `errors_total` with `asset`,
 *       `fee`, `tenant`, and `settlement` labels kept together. On exhausted
 *       retries a `504` is returned using the standard error envelope with
 *       those identifiers included; no partial export is returned.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: Full user data export
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 version:
 *                   type: string
 *                   example: "1.0"
 *                 exportedAt:
 *                   type: string
 *                   format: date-time
 *                 userAddress:
 *                   type: string
 *                 data:
 *                   type: object
 *                   properties:
 *                     escrows:
 *                       type: array
 *                       items: {}
 *                     payments:
 *                       type: array
 *                       items: {}
 *                     kyc:
 *                       type: object
 *                     reputation:
 *                       $ref: '#/components/schemas/ReputationRecord'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: |
 *           Dependency timeout after bounded retries. Standard error envelope
 *           with `asset`, `fee`, `tenant`, and `settlement` identifiers
 *           together; no partial file is returned.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /api/users/{address}/export/file:
 *   get:
 *     tags: [Users]
 *     summary: Download user data as a file
 *     description: |
 *       Downloads the user data export as a JSON file.
 *
 *       **Dependency timeout path:** Export reads are bounded by the configured
 *       timeout and retried (max 2 retries, idempotent reads only). Timeouts
 *       emit `http_request_timeouts_total` and `errors_total` with `asset`,
 *       `fee`, `tenant`, and `settlement` labels kept together. On exhausted
 *       retries a `504` is returned using the standard error envelope with
 *       those identifiers included; no partial file is streamed.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: JSON file download
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: |
 *           Dependency timeout after bounded retries. Standard error envelope
 *           with `asset`, `fee`, `tenant`, and `settlement` identifiers
 *           together; no partial file is returned.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /api/users/{address}/import:
 *   post:
 *     tags: [Users]
 *     summary: Import user data from a previously exported JSON payload
 *     description: |
 *       Imports user data from a previously exported JSON payload.
 *
 *       **Dependency timeout path:** Writes are bounded by the configured
 *       timeout and are not blindly retried; an in-flight import that times out
 *       is reconciled by re-reading the affected records before any retry, so
 *       no data is silently lost or duplicated. Timeouts emit
 *       `http_request_timeouts_total` and `errors_total` with `asset`, `fee`,
 *       `tenant`, and `settlement` labels kept together. On exhausted retries
 *       a `504` is returned using the standard error envelope with those
 *       identifiers included so the operation can be reconciled.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [data]
 *             properties:
 *               data:
 *                 type: object
 *                 description: Previously exported user data object
 *               mode:
 *                 type: string
 *                 enum: [merge, replace]
 *                 default: merge
 *     responses:
 *       200:
 *         description: Import results
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 results:
 *                   type: object
 *       400:
 *         description: Invalid import payload
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *       504:
 *         description: |
 *           Dependency timeout after bounded retries. Standard error envelope
 *           with `asset`, `fee`, `tenant`, and `settlement` identifiers
 *           together; the import can be reconciled without silent data loss.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
