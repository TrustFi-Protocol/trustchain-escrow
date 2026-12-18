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
import { query } from 'express-validator';

const router = express.Router();

/** Payment history pagination: 1 ≤ page ≤ 1,000,000 and 1 ≤ limit ≤ 100 (defaults 1 and 50). */
const paymentPaginationRules = [
  query('page')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 1_000_000 })
    .withMessage('page must be an integer between 1 and 1000000'),
  query('limit')
    .optional({ values: 'falsy' })
    .isInt({ min: 1, max: 100 })
    .withMessage('limit must be an integer between 1 and 100'),
];

const captureRawBody = (req, _res, next) => {
  let data = '';
  req.on('data', (chunk) => (data += chunk));
  req.on('end', () => {
    req.rawBody = data;
    next();
  });
};

router.post('/webhook', captureRawBody, express.json(), paymentController.webhook);

/**
 * @route  POST /api/payments/checkout
 * @body   { address: string, amountUsd: number, escrowId?: string }
 * @desc   Create a Stripe Checkout session. Requires KYC Approved status.
 */
router.post(
  '/checkout',
  authMiddleware,
  stellarAddressBody('address'),
  handleValidationErrors,
  authorizeBodyAddress('address'),
  idempotencyMiddleware,
  paymentController.createCheckout,
);

/**
 * @route  GET /api/payments/status/:sessionId
 * @desc   Get payment record by Stripe session ID.
 */
router.get('/status/:sessionId', authMiddleware, paymentController.getStatus);

/**
 * @route  GET /api/payments/:address
 * @desc   List payments for a Stellar address, newest first.
 * @query  page {number} 1–1000000 (default 1), limit {number} 1–100 (default 50)
 */
router.get(
  '/:address',
  authMiddleware,
  stellarAddressParam('address'),
  ...paymentPaginationRules,
  handleValidationErrors,
  authorizeParamAddress('address'),
  paymentController.listByAddress,
);

/**
 * @route  POST /api/payments/:paymentId/refund
 * @desc   Issue a full refund for a completed payment.
 */
router.post('/:paymentId/refund', authMiddleware, paymentController.refund);

export default router;
