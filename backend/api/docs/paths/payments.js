/**
 * @openapi
 * /api/payments/checkout:
 *   post:
 *     tags: [Payments]
 *     summary: Create a Stripe Checkout session
 *     description: |
 *       Initiates a fiat on-ramp via Stripe. Requires the user to have an Approved KYC status.
 *
 *       **Request validation:** `address` must be a valid Stellar public key (`G` + 55 base32 chars),
 *       `amountUsd` must be a finite number within `[0.01, 1000000]`, and `escrowId`, when supplied,
 *       must match `^[A-Za-z0-9_-]{1,64}$`. Invalid input is rejected with `400` before any Stripe
 *       call is made, so no payment record is created and no funds are moved.
 *
 *       **In-flight behavior:** Stripe session creation is attempted with a 10s timeout and up to
 *       2 retries on network/5xx dependency failures (exponential backoff, idempotency key derived
 *       from `address` + `amountUsd` + `escrowId`). If all attempts fail, the request returns `500`
 *       with the standard error envelope and the pending record is left in `failed` state for
 *       reconciliation — never silently dropped.
 *
 *       **Failure telemetry:** Every validation, dependency, and reconciliation failure emits a
 *       structured log/error carrying `asset`, `fee`, `tenantId`, and `settlementId` (plus
 *       `escrowId` when present) together, so asset routing can be audited end-to-end.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [address, amountUsd]
 *             properties:
 *               address:
 *                 type: string
 *                 pattern: '^G[A-Z2-7]{55}$'
 *                 description: Stellar public key of the payer
 *                 example: "GABC...XYZ"
 *               amountUsd:
 *                 type: number
 *                 minimum: 0.01
 *                 maximum: 1000000
 *                 description: Amount in USD
 *                 example: 100
 *               escrowId:
 *                 type: string
 *                 pattern: '^[A-Za-z0-9_-]{1,64}$'
 *                 description: Optional escrow ID to associate the payment with
 *                 example: "42"
 *           examples:
 *             basic:
 *               summary: Fund an escrow
 *               value:
 *                 address: "GABC...XYZ"
 *                 amountUsd: 100
 *                 escrowId: "42"
 *     responses:
 *       200:
 *         description: Stripe Checkout session created
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 sessionId:
 *                   type: string
 *                   example: "cs_test_abc123..."
 *                 url:
 *                   type: string
 *                   format: uri
 *                   example: "https://checkout.stripe.com/pay/cs_test_abc123..."
 *       400:
 *         description: Missing fields, invalid input, or KYC not approved
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               kycRequired:
 *                 value: { error: "KYC verification required before making payments" }
 *               invalidAddress:
 *                 value: { error: "address must be a valid Stellar public key" }
 *               invalidAmount:
 *                 value: { error: "amountUsd must be between 0.01 and 1000000" }
 *               invalidEscrowId:
 *                 value: { error: "escrowId must match ^[A-Za-z0-9_-]{1,64}$" }
 *       429:
 *         $ref: '#/components/responses/TooManyRequests'
 *       500:
 *         description: Stripe dependency failure after retries; pending record retained for reconciliation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               dependencyFailure:
 *                 value: { error: "Payment provider unavailable; payment retained for reconciliation" }
 *
 * /api/payments/status/{sessionId}:
 *   get:
 *     tags: [Payments]
 *     summary: Get payment record by Stripe session ID
 *     description: |
 *       `sessionId` must match `^cs_(test|live)_[A-Za-z0-9]{8,}$`; malformed IDs are rejected with `400`
 *       before any lookup. Lookups are read-only and safe to retry (timeout 5s, up to 2 retries on
 *       transient dependency errors). If the payment is still `pending` beyond the provider timeout,
 *       the record is surfaced as-is for reconciliation rather than being dropped.
 *     parameters:
 *       - name: sessionId
 *         in: path
 *         required: true
 *         description: Stripe Checkout session ID
 *         schema:
 *           type: string
 *           pattern: '^cs_(test|live)_[A-Za-z0-9]{8,}$'
 *           example: "cs_test_abc123..."
 *     responses:
 *       200:
 *         description: Payment record
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id:
 *                   type: string
 *                 sessionId:
 *                   type: string
 *                 address:
 *                   type: string
 *                 amountUsd:
 *                   type: number
 *                 status:
 *                   type: string
 *                   enum: [pending, completed, failed, refunded]
 *                 createdAt:
 *                   type: string
 *                   format: date-time
 *       400:
 *         description: Invalid sessionId format
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               invalidSessionId:
 *                 value: { error: "sessionId must match ^cs_(test|live)_[A-Za-z0-9]{8,}$" }
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/payments/{address}:
 *   get:
 *     tags: [Payments]
 *     summary: List all payments for a Stellar address
 *     description: |
 *       `address` must be a valid Stellar public key (`^G[A-Z2-7]{55}$`); malformed addresses are
 *       rejected with `400`. Listing is read-only and retry-safe (timeout 5s, up to 2 retries on
 *       transient dependency errors). Dependency failures return `500` with the standard error
 *       envelope and emit structured telemetry containing `asset`, `fee`, `tenantId`, and
 *       `settlementId` together.
 *     parameters:
 *       - $ref: '#/components/parameters/StellarAddress'
 *     responses:
 *       200:
 *         description: List of payments
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id:
 *                     type: string
 *                   amountUsd:
 *                     type: number
 *                   status:
 *                     type: string
 *                   createdAt:
 *                     type: string
 *                     format: date-time
 *       400:
 *         description: Invalid Stellar address format
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               invalidAddress:
 *                 value: { error: "address must be a valid Stellar public key" }
 *       500:
 *         $ref: '#/components/responses/InternalError'
 *
 * /api/payments/{paymentId}/refund:
 *   post:
 *     tags: [Payments]
 *     summary: Issue a full refund for a completed payment
 *     description: |
 *       `paymentId` must match `^[A-Za-z0-9_-]{1,64}$`; malformed IDs are rejected with `400`.
 *       Refunds are idempotent per `paymentId`: retries reuse the same idempotency key and return
 *       the original `refundId`. Provider calls time out after 10s with up to 2 retries on
 *       transient failures. If the provider outcome is unknown after retries, the payment is marked
 *       `refund_pending` for reconciliation and the request returns `500` — the refund is never
 *       silently lost. Failure telemetry keeps `asset`, `fee`, `tenantId`, and `settlementId`
 *       together.
 *     parameters:
 *       - name: paymentId
 *         in: path
 *         required: true
 *         description: Internal payment record ID
 *         schema:
 *           type: string
 *           pattern: '^[A-Za-z0-9_-]{1,64}$'
 *     responses:
 *       200:
 *         description: Refund issued
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 refundId:
 *                   type: string
 *       400:
 *         description: Invalid paymentId or payment not eligible for refund
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               invalidPaymentId:
 *                 value: { error: "paymentId must match ^[A-Za-z0-9_-]{1,64}$" }
 *               notEligible:
 *                 value: { error: "Payment not eligible for refund" }
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       500:
 *         description: Refund provider failure after retries; payment retained as refund_pending for reconciliation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               dependencyFailure:
 *                 value: { error: "Refund provider unavailable; payment retained for reconciliation" }
 *
 * /api/payments/webhook:
 *   post:
 *     tags: [Payments]
 *     summary: Stripe webhook receiver
 *     description: |
 *       Receives Stripe webhook events to update payment status. The request body must be the raw
 *       payload for signature verification. This endpoint is called by Stripe, not by API consumers.
 *
 *       **Validation:** the `Stripe-Signature` header must be present and valid, and the payload must
 *       be a JSON object with a non-empty `type` string and an `id` matching `^evt_[A-Za-z0-9]{8,}$`.
 *       Invalid signatures or payloads are rejected with `400` and no state change is applied.
 *
 *       **Idempotency & reconciliation:** events are deduplicated by `id`; replays return `200`
 *       without re-applying state. Processing is retried up to 2 times on transient dependency
 *       failures (timeout 10s). If processing still fails, the event is persisted to the
 *       reconciliation queue and `500` is returned so Stripe retries — events are never silently
 *       dropped. Failure telemetry keeps `asset`, `fee`, `tenantId`, and `settlementId` together.
 *     parameters:
 *       - name: Stripe-Signature
 *         in: header
 *         required: true
 *         description: Stripe webhook signature header
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [id, type]
 *             properties:
 *               id:
 *                 type: string
 *                 pattern: '^evt_[A-Za-z0-9]{8,}$'
 *               type:
 *                 type: string
 *                 minLength: 1
 *             description: Stripe event object
 *     responses:
 *       200:
 *         description: Webhook processed (or duplicate event acknowledged)
 *       400:
 *         description: Invalid signature or payload
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               invalidSignature:
 *                 value: { error: "Invalid Stripe signature" }
 *               invalidPayload:
 *                 value: { error: "Webhook payload must include id and type" }
 *       500:
 *         description: Processing failed after retries; event queued for reconciliation
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/Error'
 *             examples:
 *               dependencyFailure:
 *                 value: { error: "Webhook processing failed; event queued for reconciliation" }
 */
