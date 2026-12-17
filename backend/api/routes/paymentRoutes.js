import express from 'express';
import { idempotencyMiddleware } from '../../lib/idempotency.js';
import paymentController from '../controllers/paymentController.js';
import {
  stellarAddressParam,
  stellarAddressBody,
  handleValidationErrors,
} from '../../middleware/validation.js';
import authMiddleware from '../middleware/auth.js';
import { authorizeBodyAddress, authorizeParamAddress } from '../middleware/authorization.js';
import { body, param } from 'express-validator';

const router = express.Router();

const captureRawBody = (req, _res, next) => {
  let data = '';
  req.on('data', (chunk) => (data += chunk));
  req.on('end', () => {
    req.rawBody = data;
    next();
  });
};

const checkoutValidation = [
  body('amountUsd')
    .exists({ checkFalsy: true })
    .withMessage('amountUsd is required')
    .bail()
    .isFloat({ gt: 0 })
    .withMessage('amountUsd must be a positive number'),
  body('escrowId')
    .optional()
    .isString()
    .withMessage('escrowId must be a string')
    .trim()
    .notEmpty()
    .withMessage('escrowId cannot be empty when provided'),
  body('asset')
    .optional()
    .isString()
    .withMessage('asset must be a string')
    .trim()
    .notEmpty()
    .withMessage('asset cannot be empty when provided'),
  body('fee')
    .optional()
    .isFloat({ gte: 0 })
    .withMessage('fee must be a non-negative number'),
  body('tenantId')
    .optional()
    .isString()
    .withMessage('tenantId must be a string')
    .trim()
    .notEmpty()
    .withMessage('tenantId cannot be empty when provided'),
];

const sessionIdValidation = [
  param('sessionId')
    .exists({ checkFalsy: true })
    .withMessage('sessionId is required')
    .bail()
    .isString()
    .withMessage('sessionId must be a string')
    .trim()
    .notEmpty()
    .withMessage('sessionId cannot be empty'),
];

const paymentIdValidation = [
  param('paymentId')
    .exists({ checkFalsy: true })
    .withMessage('paymentId is required')
    .bail()
    .isString()
    .withMessage('paymentId must be a string')
    .trim()
    .notEmpty()
    .withMessage('paymentId cannot be empty'),
];

const webhookValidation = [
  body('type')
    .exists({ checkFalsy: true })
    .withMessage('webhook type is required')
    .bail()
    .isString()
    .withMessage('webhook type must be a string'),
  body('data')
    .exists()
    .withMessage('webhook data is required')
    .bail()
    .isObject()
    .withMessage('webhook data must be an object'),
];

/**
 * Emits structured failure telemetry for dependency failures while keeping
 * asset, fee, tenant, and settlement identifiers together in one record.
 * Never swallows the error: the standard error envelope is returned.
 */
const dependencyFailureTelemetry = (operation) => (err, req, res, next) => {
  const status = err?.status || err?.statusCode || 500;
  if (status >= 500 || err?.code === 'DEPENDENCY_FAILURE') {
    const context = {
      operation,
      route: `${req.method} ${req.baseUrl}${req.path}`,
      requestId: req.id || req.headers?.['x-request-id'] || null,
      asset: req.body?.asset || req.params?.asset || null,
      fee: req.body?.fee ?? null,
      tenantId: req.body?.tenantId || req.headers?.['x-tenant-id'] || null,
      settlementId:
        req.body?.escrowId ||
        req.params?.paymentId ||
        req.params?.sessionId ||
        null,
      errorCode: err?.code || 'DEPENDENCY_FAILURE',
      errorMessage: err?.message || 'Dependency failure',
    };
    // eslint-disable-next-line no-console
    console.error('[payments.dependency_failure]', JSON.stringify(context));
  }
  return next(err);
};

router.post(
  '/webhook',
  captureRawBody,
  express.json(),
  webhookValidation,
  handleValidationErrors,
  dependencyFailureTelemetry('webhook'),
  paymentController.webhook,
);

/**
 * @route  POST /api/payments/checkout
 * @body   { address: string, amountUsd: number, escrowId?: string }
 * @desc   Create a Stripe Checkout session. Requires KYC Approved status.
 */
router.post(
  '/checkout',
  authMiddleware,
  stellarAddressBody('address'),
  checkoutValidation,
  handleValidationErrors,
  authorizeBodyAddress('address'),
  idempotencyMiddleware,
  dependencyFailureTelemetry('checkout'),
  paymentController.createCheckout,
);

/**
 * @route  GET /api/payments/status/:sessionId
 * @desc   Get payment record by Stripe session ID.
 */
router.get(
  '/status/:sessionId',
  authMiddleware,
  sessionIdValidation,
  handleValidationErrors,
  dependencyFailureTelemetry('status'),
  paymentController.getStatus,
);

/**
 * @route  GET /api/payments/:address
 * @desc   List all payments for a Stellar address.
 */
router.get(
  '/:address',
  authMiddleware,
  stellarAddressParam('address'),
  handleValidationErrors,
  authorizeParamAddress('address'),
  dependencyFailureTelemetry('list'),
  paymentController.listByAddress,
);

/**
 * @route  POST /api/payments/:paymentId/refund
 * @desc   Issue a full refund for a completed payment.
 */
router.post(
  '/:paymentId/refund',
  authMiddleware,
  paymentIdValidation,
  handleValidationErrors,
  dependencyFailureTelemetry('refund'),
  paymentController.refund,
);

export default router;
