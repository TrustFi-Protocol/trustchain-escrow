import { validationResult, query, param, body } from 'express-validator';

/** Maximum unsigned 64-bit integer (inclusive) for on-chain / DB escrow identifiers. */
const U64_MAX = 18446744073709551615n;

/**
 * Runs express-validator chains and, on failure, responds with HTTP 400 and a stable JSON body.
 *
 * Response shape:
 * `{ error: 'Validation failed', details: [{ field, message, location }] }`
 *
 * @param {import('express-validator').ValidationChain[]} chains
 * @returns {import('express').RequestHandler}
 */
export function validate(chains) {
  return async (req, res, next) => {
    await Promise.all(chains.map((c) => c.run(req)));
    const result = validationResult(req);
    if (result.isEmpty()) {
      return next();
    }
    const details = result.array({ onlyFirstError: false }).map((e) => ({
      field: e.path,
      message: e.msg,
      location: e.location,
    }));
    return res.status(400).json({
      error: 'Validation failed',
      details,
    });
  };
}

// ── Dispute API schemas (express-validator chains) ───────────────────────────

/**
 * GET /api/disputes — query parameters
 *
 * | Field  | Required | Type    | Rules                          |
 * |--------|----------|---------|--------------------------------|
 * | page   | no       | integer | 1 ≤ page ≤ 1_000_000           |
 * | limit  | no       | integer | 1 ≤ limit ≤ 100                |
 *
 * Omitted or empty (falsy) values fall through to controller defaults.
 */
export const disputeListQueryRules = [
  query('page')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 1_000_000 })
    .withMessage('page must be an integer between 1 and 1000000'),
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 100 })
    .withMessage('limit must be an integer between 1 and 100'),
];

/**
 * GET /api/disputes/:escrowId — route parameter
 *
 * | Field     | Required | Type   | Rules                                                |
 * |-----------|----------|--------|------------------------------------------------------|
 * | escrowId  | yes      | string | Decimal digits only, 1 ≤ value ≤ 2^64−1, length ≤ 20 |
 */
export const disputeEscrowIdParamRules = [
  param('escrowId')
    .trim()
    .notEmpty()
    .withMessage('escrowId is required')
    .matches(/^[0-9]+$/)
    .withMessage('escrowId must be a non-negative decimal string')
    .isLength({ min: 1, max: 20 })
    .withMessage('escrowId must be between 1 and 20 digits')
    .custom((value) => {
      try {
        const n = BigInt(value);
        if (n < 1n || n > U64_MAX) {
          throw new Error('out of range');
        }
        return true;
      } catch {
        throw new Error('escrowId must be a valid escrow identifier');
      }
    }),
];

// ── Search API schemas ────────────────────────────────────────────────────────

const SEARCH_MAX_Q_LENGTH = 200;

/**
 * GET /api/search — query parameters
 *
 * | Field  | Required | Type    | Rules                             |
 * |--------|----------|---------|-----------------------------------|
 * | q      | no       | string  | max 200 chars, stripped of control chars |
 * | limit  | no       | integer | 1 ≤ limit ≤ 100                   |
 * | from   | no       | integer | 0 ≤ from                          |
 */
export const searchQueryRules = [
  query('q')
    .optional({ values: 'falsy' })
    .isString()
    .withMessage('q must be a string')
    .isLength({ max: SEARCH_MAX_Q_LENGTH })
    .withMessage(`q must not exceed ${SEARCH_MAX_Q_LENGTH} characters`)
    // Strip ASCII control characters (U+0000–U+001F and DEL) that could
    // pollute log output or corrupt Elasticsearch query strings.
    // eslint-disable-next-line no-control-regex
    .customSanitizer((v) => v.replace(/[\x00-\x1F\x7F]/g, '')),
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 100 })
    .withMessage('limit must be an integer between 1 and 100'),
  query('from')
    .optional({ values: 'falsy' })
    .isInt({ min: 0 })
    .withMessage('from must be a non-negative integer'),
];

// ── Webhook API schemas ───────────────────────────────────────────────────────

/**
 * POST /api/webhooks/subscribe — request body
 *
 * | Field      | Required | Type     | Rules                         |
 * |------------|----------|----------|-------------------------------|
 * | url        | yes      | string   | valid HTTPS URL               |
 * | eventTypes | yes      | string[] | non-empty, max 20 items       |
 */
export const webhookSubscribeRules = [
  body('url')
    .notEmpty()
    .withMessage('url is required')
    .isURL({ protocols: ['https'], require_protocol: true })
    .withMessage('url must be a valid HTTPS URL'),
  body('eventTypes')
    .isArray({ min: 1, max: 20 })
    .withMessage('eventTypes must be a non-empty array with at most 20 entries'),
  body('eventTypes.*').isString().withMessage('each eventType must be a string'),
];

// ── TrustFi multi-asset flow schemas ──────────────────────────────────────────
//
// Every TrustFi operation carries the same routing context: asset, fee, tenant
// and settlement identifiers. The chains below validate that context so the
// path contracts (audit, payments, health) have matching runtime enforcement
// and invalid input is rejected with the standard 400 validation envelope.

/** Asset codes: 1–16 chars, uppercase alphanumerics (e.g. XLM, USDC, ETH). */
const ASSET_CODE_REGEX = /^[A-Z0-9]{1,16}$/;

/** Tenant identifiers: 1–64 chars of [A-Za-z0-9._-]. */
const TENANT_ID_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

/** Settlement identifiers: 1–128 chars of [A-Za-z0-9._:-]. */
const SETTLEMENT_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

/** Fee amounts: non-negative decimal string with at most 18 fractional digits. */
const FEE_AMOUNT_REGEX = /^[0-9]+(\.[0-9]{1,18})?$/;

/**
 * Validates a decimal string against the unsigned 64-bit integer range.
 *
 * @param {string} value
 * @returns {boolean}
 */
function isU64Decimal(value) {
  if (typeof value !== 'string' || !/^[0-9]{1,20}$/.test(value)) {
    return false;
  }
  try {
    const n = BigInt(value);
    return n >= 0n && n <= U64_MAX;
  } catch {
    return false;
  }
}

/**
 * Shared TrustFi routing-context rules used by all multi-asset endpoints.
 *
 * | Field        | Required | Type   | Rules                                   |
 * |--------------|----------|--------|-----------------------------------------|
 * | asset        | yes      | string | 1–16 uppercase alphanumerics            |
 * | tenantId     | yes      | string | 1–64 chars of [A-Za-z0-9._-]            |
 * | settlementId | yes      | string | 1–128 chars of [A-Za-z0-9._:-]          |
 * | feeAmount    | no       | string | non-negative decimal, ≤ 18 decimals     |
 */
export const trustfiContextRules = [
  body('asset')
    .trim()
    .notEmpty()
    .withMessage('asset is required')
    .matches(ASSET_CODE_REGEX)
    .withMessage('asset must be 1-16 uppercase alphanumeric characters'),
  body('tenantId')
    .trim()
    .notEmpty()
    .withMessage('tenantId is required')
    .matches(TENANT_ID_REGEX)
    .withMessage('tenantId must be 1-64 characters of [A-Za-z0-9._-]'),
  body('settlementId')
    .trim()
    .notEmpty()
    .withMessage('settlementId is required')
    .matches(SETTLEMENT_ID_REGEX)
    .withMessage('settlementId must be 1-128 characters of [A-Za-z0-9._:-]'),
  body('feeAmount')
    .optional({ values: 'falsy' })
    .isString()
    .withMessage('feeAmount must be a decimal string')
    .matches(FEE_AMOUNT_REGEX)
    .withMessage('feeAmount must be a non-negative decimal with at most 18 fractional digits'),
];

/**
 * GET /api/audit — query parameters for the TrustFi audit trail.
 *
 * | Field        | Required | Type    | Rules                                   |
 * |--------------|----------|---------|-----------------------------------------|
 * | asset        | no       | string  | 1–16 uppercase alphanumerics            |
 * | tenantId     | no       | string  | 1–64 chars of [A-Za-z0-9._-]            |
 * | settlementId | no       | string  | 1–128 chars of [A-Za-z0-9._:-]          |
 * | page         | no       | integer | 1 ≤ page ≤ 1_000_000                    |
 * | limit        | no       | integer | 1 ≤ limit ≤ 100                         |
 */
export const auditQueryRules = [
  query('asset')
    .optional({ values: 'falsy' })
    .trim()
    .matches(ASSET_CODE_REGEX)
    .withMessage('asset must be 1-16 uppercase alphanumeric characters'),
  query('tenantId')
    .optional({ values: 'falsy' })
    .trim()
    .matches(TENANT_ID_REGEX)
    .withMessage('tenantId must be 1-64 characters of [A-Za-z0-9._-]'),
  query('settlementId')
    .optional({ values: 'falsy' })
    .trim()
    .matches(SETTLEMENT_ID_REGEX)
    .withMessage('settlementId must be 1-128 characters of [A-Za-z0-9._:-]'),
  query('page')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 1_000_000 })
    .withMessage('page must be an integer between 1 and 1000000'),
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 100 })
    .withMessage('limit must be an integer between 1 and 100'),
];

/**
 * POST /api/payments/checkout — request body.
 *
 * Extends the shared TrustFi routing context with the escrow amount.
 *
 * | Field        | Required | Type   | Rules                                   |
 * |--------------|----------|--------|-----------------------------------------|
 * | asset        | yes      | string | 1–16 uppercase alphanumerics            |
 * | tenantId     | yes      | string | 1–64 chars of [A-Za-z0-9._-]            |
 * | settlementId | yes      | string | 1–128 chars of [A-Za-z0-9._:-]          |
 * | feeAmount    | no       | string | non-negative decimal, ≤ 18 decimals     |
 * | amount       | yes      | string | non-negative decimal, ≤ 18 decimals     |
 */
export const paymentCheckoutRules = [
  ...trustfiContextRules,
  body('amount')
    .notEmpty()
    .withMessage('amount is required')
    .isString()
    .withMessage('amount must be a decimal string')
    .matches(FEE_AMOUNT_REGEX)
    .withMessage('amount must be a non-negative decimal with at most 18 fractional digits'),
];

/**
 * GET /api/payments/:escrowId — route parameter plus optional routing context.
 *
 * | Field        | Required | Type   | Rules                                   |
 * |--------------|----------|--------|-----------------------------------------|
 * | escrowId     | yes      | string | decimal digits, 0 ≤ value ≤ 2^64−1      |
 * | asset        | no       | string | 1–16 uppercase alphanumerics            |
 * | tenantId     | no       | string | 1–64 chars of [A-Za-z0-9._-]            |
 * | settlementId | no       | string | 1–128 chars of [A-Za-z0-9._:-]          |
 */
export const paymentStatusRules = [
  param('escrowId')
    .trim()
    .notEmpty()
    .withMessage('escrowId is required')
    .custom((value) => {
      if (!isU64Decimal(value)) {
        throw new Error('escrowId must be a valid unsigned 64-bit integer');
      }
      return true;
    }),
  query('asset')
    .optional({ values: 'falsy' })
    .trim()
    .matches(ASSET_CODE_REGEX)
    .withMessage('asset must be 1-16 uppercase alphanumeric characters'),
  query('tenantId')
    .optional({ values: 'falsy' })
    .trim()
    .matches(TENANT_ID_REGEX)
    .withMessage('tenantId must be 1-64 characters of [A-Za-z0-9._-]'),
  query('settlementId')
    .optional({ values: 'falsy' })
    .trim()
    .matches(SETTLEMENT_ID_REGEX)
    .withMessage('settlementId must be 1-128 characters of [A-Za-z0-9._:-]'),
];

/**
 * POST /api/payments/:escrowId/refund — route parameter plus refund body.
 *
 * | Field        | Required | Type   | Rules                                   |
 * |--------------|----------|--------|-----------------------------------------|
 * | escrowId     | yes      | string | decimal digits, 0 ≤ value ≤ 2^64−1      |
 * | asset        | yes      | string | 1–16 uppercase alphanumerics            |
 * | tenantId     | yes      | string | 1–64 chars of [A-Za-z0-9._-]            |
 * | settlementId | yes      | string | 1–128 chars of [A-Za-z0-9._:-]          |
 * | feeAmount    | no       | string | non-negative decimal, ≤ 18 decimals     |
 * | reason       | no       | string | max 500 chars                           |
 */
export const paymentRefundRules = [
  param('escrowId')
    .trim()
    .notEmpty()
    .withMessage('escrowId is required')
    .custom((value) => {
      if (!isU64Decimal(value)) {
        throw new Error('escrowId must be a valid unsigned 64-bit integer');
      }
      return true;
    }),
  ...trustfiContextRules,
  body('reason')
    .optional({ values: 'falsy' })
    .isString()
    .withMessage('reason must be a string')
    .isLength({ max: 500 })
    .withMessage('reason must not exceed 500 characters'),
];

/**
 * GET /api/health — optional probe query parameters.
 *
 * | Field        | Required | Type   | Rules                                   |
 * |--------------|----------|--------|-----------------------------------------|
 * | asset        | no       | string | 1–16 uppercase alphanumerics            |
 * | tenantId     | no       | string | 1–64 chars of [A-Za-z0-9._-]            |
 * | settlementId | no       | string | 1–128 chars of [A-Za-z0-9._:-]          |
 * | deep         | no       | string | 'true' or 'false'                       |
 */
export const healthProbeQueryRules = [
  query('asset')
    .optional({ values: 'falsy' })
    .trim()
    .matches(ASSET_CODE_REGEX)
    .withMessage('asset must be 1-16 uppercase alphanumeric characters'),
  query('tenantId')
    .optional({ values: 'falsy' })
    .trim()
    .matches(TENANT_ID_REGEX)
    .withMessage('tenantId must be 1-64 characters of [A-Za-z0-9._-]'),
  query('settlementId')
    .optional({ values: 'falsy' })
    .trim()
    .matches(SETTLEMENT_ID_REGEX)
    .withMessage('settlementId must be 1-128 characters of [A-Za-z0-9._:-]'),
  query('deep')
    .optional({ values: 'falsy' })
    .isIn(['true', 'false'])
    .withMessage('deep must be either "true" or "false"'),
];
