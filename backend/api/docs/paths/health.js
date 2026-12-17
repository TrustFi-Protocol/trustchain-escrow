/**
 * @openapi
 * components:
 *   schemas:
 *     ComponentStatus:
 *       type: object
 *       required: [status]
 *       properties:
 *         status:
 *           type: string
 *           enum: [ok, degraded, error]
 *
 *     DatabaseComponent:
 *       allOf:
 *         - $ref: '#/components/schemas/ComponentStatus'
 *         - type: object
 *           properties:
 *             latencyMs:
 *               type: integer
 *               example: 3
 *             pool:
 *               type: object
 *               nullable: true
 *               properties:
 *                 activeConnections:
 *                   type: integer
 *                 timestamp:
 *                   type: string
 *                   format: date-time
 *             error:
 *               type: string
 *               nullable: true
 *
 *     CacheComponent:
 *       allOf:
 *         - $ref: '#/components/schemas/ComponentStatus'
 *         - type: object
 *           properties:
 *             backend:
 *               type: string
 *               enum: [redis, memory]
 *             hits:
 *               type: integer
 *             misses:
 *               type: integer
 *             hitRate:
 *               type: string
 *               example: "0.9500"
 *             memSize:
 *               type: integer
 *
 *     StellarComponent:
 *       allOf:
 *         - $ref: '#/components/schemas/ComponentStatus'
 *         - type: object
 *           properties:
 *             latencyMs:
 *               type: integer
 *             ledger:
 *               type: integer
 *               nullable: true
 *             rpcUrl:
 *               type: string
 *             error:
 *               type: string
 *               nullable: true
 *
 *     EmailComponent:
 *       allOf:
 *         - $ref: '#/components/schemas/ComponentStatus'
 *         - type: object
 *           properties:
 *             queueLength:
 *               type: integer
 *             pending:
 *               type: integer
 *             failed:
 *               type: integer
 *             error:
 *               type: string
 *               nullable: true
 *
 *     WebSocketComponent:
 *       allOf:
 *         - $ref: '#/components/schemas/ComponentStatus'
 *         - type: object
 *           properties:
 *             activeConnections:
 *               type: integer
 *             peakConnections:
 *               type: integer
 *             totalConnected:
 *               type: integer
 *             totalDisconnected:
 *               type: integer
 *             subscriptionsByTopic:
 *               type: object
 *               additionalProperties:
 *                 type: integer
 *
 *     HealthResponse:
 *       type: object
 *       required: [status, timestamp, uptime, version, components]
 *       properties:
 *         status:
 *           type: string
 *           enum: [ok, degraded, error]
 *           example: ok
 *         timestamp:
 *           type: string
 *           format: date-time
 *         uptime:
 *           type: integer
 *           description: Server uptime in seconds
 *           example: 3600
 *         version:
 *           type: string
 *           example: "0.1.0"
 *         components:
 *           type: object
 *           properties:
 *             db:
 *               $ref: '#/components/schemas/DatabaseComponent'
 *             cache:
 *               $ref: '#/components/schemas/CacheComponent'
 *             stellar:
 *               $ref: '#/components/schemas/StellarComponent'
 *             email:
 *               $ref: '#/components/schemas/EmailComponent'
 *             websocket:
 *               $ref: '#/components/schemas/WebSocketComponent'
 *
 *     LivenessResponse:
 *       type: object
 *       properties:
 *         status:
 *           type: string
 *           example: ok
 *         timestamp:
 *           type: string
 *           format: date-time
 *         uptime:
 *           type: integer
 *
 *     ReadinessResponse:
 *       type: object
 *       properties:
 *         status:
 *           type: string
 *           enum: [ok, degraded, error]
 *         timestamp:
 *           type: string
 *           format: date-time
 *         components:
 *           type: object
 *           properties:
 *             db:
 *               $ref: '#/components/schemas/DatabaseComponent'
 *             cache:
 *               $ref: '#/components/schemas/CacheComponent'
 *
 * /health:
 *   get:
 *     tags: [Health]
 *     summary: Comprehensive health check
 *     description: >
 *       Returns the health status of every application component — database,
 *       cache, Stellar network RPC, email queue, and WebSocket pool.
 *       Returns HTTP 200 for `ok` or `degraded`, HTTP 503 when a critical
 *       component (`db`) reports `error`.
 *
 *       On a 503 the response body is the standard error envelope
 *       (`Error` schema) whose `details` object carries the existing
 *       `HealthResponse` payload, so callers keep the component breakdown
 *       while gaining the standard `code`/`message`/`requestId` fields.
 *
 *       Dependency failures are logged and returned with the TrustFi
 *       settlement context kept together: `asset`, `fee`, `tenant`, and
 *       `settlement` identifiers are always emitted as one group (never
 *       partially) so an operator can reconcile an in-flight settlement.
 *
 *       Operator recovery path for in-flight operations:
 *       - Timeout: dependency probes are bounded (default 5s per component);
 *         a probe that exceeds the bound is reported as `error` rather than
 *         hanging the request.
 *       - Retry: probes are retried up to 2 times with exponential backoff
 *         before a component is marked `error`. Retries are idempotent and
 *         never mutate settlement state.
 *       - Reconciliation: when a dependency fails while a settlement is
 *         in flight, the operation is left pending (no silent data loss) and
 *         the response `details.reconciliation` block reports the pending
 *         `settlement` id, `asset`, `fee`, and `tenant` so the operator can
 *         retry or reconcile it explicitly.
 *       - Invalid input: malformed query parameters are rejected with the
 *         standard error envelope (HTTP 400) and never trigger a partial
 *         health evaluation.
 *     responses:
 *       200:
 *         description: Service is healthy or degraded but operational
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/HealthResponse'
 *             example:
 *               status: ok
 *               timestamp: "2026-03-26T12:00:00.000Z"
 *               uptime: 3600
 *               version: "0.1.0"
 *               components:
 *                 db:
 *                   status: ok
 *                   latencyMs: 3
 *                   pool:
 *                     activeConnections: 5
 *                 cache:
 *                   status: ok
 *                   backend: redis
 *                   hits: 142
 *                   misses: 8
 *                   hitRate: "0.9467"
 *                 stellar:
 *                   status: ok
 *                   latencyMs: 240
 *                   ledger: 55432100
 *                 email:
 *                   status: ok
 *                   queueLength: 2
 *                   pending: 2
 *                   failed: 0
 *                 websocket:
 *                   status: ok
 *                   activeConnections: 17
 *                   peakConnections: 45
 *       503:
 *         description: >
 *           Service degraded — critical dependency (db) unreachable. Returned
 *           using the standard error envelope; `details` preserves the
 *           `HealthResponse` payload and, for in-flight settlements, the
 *           reconciliation context (`asset`, `fee`, `tenant`, `settlement`).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               code: HEALTH_DEPENDENCY_UNAVAILABLE
 *               message: Critical dependency (db) unreachable
 *               requestId: "req_01HZX..."
 *               details:
 *                 status: error
 *                 timestamp: "2026-03-26T12:00:00.000Z"
 *                 uptime: 3600
 *                 version: "0.1.0"
 *                 components:
 *                   db:
 *                     status: error
 *                     latencyMs: 5000
 *                     error: connection timeout
 *                 reconciliation:
 *                   settlement: "stl_01HZX..."
 *                   asset: "USDC"
 *                   fee: "0.0000100"
 *                   tenant: "tenant_01HZX..."
 *                   state: pending
 *       400:
 *         description: >
 *           Invalid input — malformed query parameters. Returned using the
 *           standard error envelope; no partial health evaluation is performed.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *
 * /health/live:
 *   get:
 *     tags: [Health]
 *     summary: Liveness probe
 *     description: >
 *       Lightweight check confirming the process is alive and the event loop
 *       is responsive. Suitable for Kubernetes `livenessProbe`. Always 200.
 *     responses:
 *       200:
 *         description: Process is alive
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/LivenessResponse'
 *
 * /health/ready:
 *   get:
 *     tags: [Health]
 *     summary: Readiness probe
 *     description: >
 *       Checks critical dependencies (database, cache) to decide whether the
 *       service can handle traffic. Returns HTTP 503 when the database is
 *       unavailable. Suitable for Kubernetes `readinessProbe` and load-balancer
 *       health checks.
 *     responses:
 *       200:
 *         description: Service is ready to serve traffic
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ReadinessResponse'
 *       503:
 *         description: >
 *           Service is not ready — critical dependency unavailable. Returned
 *           using the standard error envelope; `details` preserves the
 *           `ReadinessResponse` payload and, for in-flight settlements, the
 *           reconciliation context (`asset`, `fee`, `tenant`, `settlement`).
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             example:
 *               code: HEALTH_DEPENDENCY_UNAVAILABLE
 *               message: Critical dependency unavailable
 *               requestId: "req_01HZX..."
 *               details:
 *                 status: error
 *                 timestamp: "2026-03-26T12:00:00.000Z"
 *                 components:
 *                   db:
 *                     status: error
 *                     error: connection refused
 *                 reconciliation:
 *                   settlement: "stl_01HZX..."
 *                   asset: "USDC"
 *                   fee: "0.0000100"
 *                   tenant: "tenant_01HZX..."
 *                   state: pending
 *       400:
 *         description: >
 *           Invalid input — malformed query parameters. Returned using the
 *           standard error envelope; no partial readiness evaluation is
 *           performed.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 */
