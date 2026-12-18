import express from 'express';
import adminAuth from '../middleware/adminAuth.js';
import authMiddleware from '../middleware/auth.js';
import { authorizeBodyAddress, authorizeParamAddress } from '../middleware/authorization.js';
import kycController from '../controllers/kycController.js';
import {
  stellarAddressParam,
  stellarAddressBody,
  handleValidationErrors,
} from '../../middleware/validation.js';

const router = express.Router();

// The global request timeout returns 503. Never replay writes on an unknown outcome.
function trackKycOperation(req, res, next) {
  res.once('finish', () => {
    if (res.statusCode < 500) return;
    const { asset, fee, settlementId } = req.body ?? {};
    req.log?.warn({
      tenantId: req.tenant?.id,
      asset: typeof asset === 'string' ? asset : null,
      fee: ['number', 'string'].includes(typeof fee) ? fee : null,
      settlementId: typeof settlementId === 'string' ? settlementId : null,
      operation: req.route.path,
      status: res.statusCode,
      retry: req.method === 'GET' ? 'retry_read' : 'check_status_before_replay',
    }, 'KYC operation failed');
  });
  next();
}

const captureRawBody = (req, _res, next) => {
  let data = '';
  req.on('data', (chunk) => (data += chunk));
  req.on('end', () => {
    req.rawBody = data;
    next();
  });
  req.on('error', (err) => {
    const error = new Error(`Failed to read KYC webhook request body: ${err.message}`, {
      cause: err,
    });
    error.status = 400;
    next(error);
  });
};

/**
 * @route  POST /api/kyc/token
 * @desc   Generate a Sumsub SDK access token for the frontend widget.
 * @body   { address: string }
 */
router.post(
  '/token',
  authMiddleware,
  stellarAddressBody('address'),
  handleValidationErrors,
  authorizeBodyAddress('address'),
  kycController.getToken,
);

/**
 * @route  GET /api/kyc/status/:address
 * @desc   Get KYC verification status for a Stellar address.
 */
router.get(
  '/status/:address',
  authMiddleware,
  stellarAddressParam('address'),
  handleValidationErrors,
  authorizeParamAddress('address'),
  trackKycOperation,
  kycController.getStatus,
);

/**
 * @route  POST /api/kyc/webhook
 * @desc   Sumsub webhook endpoint — updates verification status.
 */
router.post('/webhook', trackKycOperation, captureRawBody, express.json(), kycController.webhook);
router.get('/admin', adminAuth, kycController.adminList);
router.get('/admin/:address/history', adminAuth, kycController.adminHistory);
router.patch('/admin/:address/status', adminAuth, express.json(), trackKycOperation, kycController.adminOverride);

export default router;
