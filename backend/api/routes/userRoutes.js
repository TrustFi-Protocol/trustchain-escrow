import express from 'express';
import userController from '../controllers/userController.js';
import {
  stellarAddressParam,
  paginationQuery,
  handleValidationErrors,
} from '../../middleware/validation.js';
import exportController from '../controllers/exportController.js';
import authMiddleware from '../middleware/auth.js';
import { authorizeParamAddress } from '../middleware/authorization.js';
import adminAuth, { optionalAdminAuth } from '../middleware/adminAuth.js';
import { createSlidingWindowRateLimiter } from '../middleware/rateLimiter.js';

const router = express.Router();
router.use(optionalAdminAuth, authMiddleware);

const validateAddress = [stellarAddressParam('address'), handleValidationErrors];
const validatePagination = [...paginationQuery, handleValidationErrors];

/**
 * Attach TrustFi multi-asset operation context (asset, fee, tenant, settlement
 * identifiers) to the request so downstream controllers and error handlers can
 * log and surface it together. Values are read from the query string or body
 * and are never required, preserving existing route contracts.
 */
const attachOperationContext = (req, res, next) => {
  const source = { ...(req.query || {}), ...(req.body || {}) };
  const pick = (key) => (typeof source[key] === 'string' && source[key].trim() ? source[key].trim() : undefined);
  req.operationContext = {
    asset: pick('asset') || pick('assetCode') || pick('assetId'),
    fee: pick('fee') || pick('feeAmount'),
    tenant: pick('tenant') || pick('tenantId'),
    settlement: pick('settlement') || pick('settlementId'),
  };
  next();
};

/**
 * Reject malformed multi-asset retry identifiers explicitly instead of letting
 * them flow into settlement logic. Only validates fields that were supplied so
 * existing callers are unaffected.
 */
const validateOperationContext = (req, res, next) => {
  const ctx = req.operationContext || {};
  const invalid = [];
  if (ctx.asset !== undefined && !/^[A-Za-z0-9:_-]{1,64}$/.test(ctx.asset)) invalid.push('asset');
  if (ctx.tenant !== undefined && !/^[A-Za-z0-9:_-]{1,64}$/.test(ctx.tenant)) invalid.push('tenant');
  if (ctx.settlement !== undefined && !/^[A-Za-z0-9:_-]{1,64}$/.test(ctx.settlement)) invalid.push('settlement');
  if (ctx.fee !== undefined && !/^\d+(\.\d+)?$/.test(ctx.fee)) invalid.push('fee');
  if (invalid.length > 0) {
    return res.status(400).json({
      success: false,
      error: 'Invalid operation context',
      details: invalid.map((field) => `${field} is malformed`),
      context: ctx,
    });
  }
  return next();
};

const operationContext = [attachOperationContext, validateOperationContext];
const exportRateLimit = createSlidingWindowRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 3,
  prefix: 'data-export',
  message: 'Too many export requests for this address. Please try again later.',
  keyGenerator: (req) => `data-export:address:${req.params?.address || 'unknown'}`,
});

router.get('/:address', validateAddress, operationContext, userController.getUserProfile);
router.get('/:address/escrows', validateAddress, validatePagination, operationContext, userController.getUserEscrows);
router.get('/:address/stats', validateAddress, operationContext, userController.getUserStats);

/**
 * @route  GET /api/users/:address/export
 * @desc   Export all user data in JSON format
 * @returns { version, exportedAt, userAddress, data: { escrows, payments, kyc, reputation } }
 */
router.get('/:address/export', exportRateLimit, exportController.exportUserData);

/**
 * @route  POST /api/users/:address/import
 * @desc   Import user data from JSON
 * @body   { data: {...}, mode: 'merge' | 'replace' }
 * @returns { success, results }
 */
router.post('/:address/import', authorizeParamAddress('address'), operationContext, exportController.importUserData);

/**
 * @route  GET /api/users/:address/export/file
 * @desc   Download user data as a file
 * @returns { file: 'data.json', content: {...} }
 */
router.get('/:address/export/file', exportRateLimit, exportController.downloadExportFile);

/**
 * @route  POST /api/users/:address/export/jobs
 * @desc   Queue a background export job
 */
router.post('/:address/export/jobs', exportRateLimit, operationContext, exportController.createExportJob);

/**
 * @route  GET /api/users/:address/export/jobs/:jobId
 * @desc   Get status of an export job
 */
router.get('/:address/export/jobs/:jobId', operationContext, exportController.getExportJobStatus);

/**
 * @route  POST /api/users/:address/export/jobs/:jobId/cancel
 * @route  DELETE /api/users/:address/export/jobs/:jobId
 * @desc   Cancel a queued or running export job
 */
router.post('/:address/export/jobs/:jobId/cancel', operationContext, exportController.cancelExportJob);
router.delete('/:address/export/jobs/:jobId', operationContext, exportController.cancelExportJob);

/**
 * @route  DELETE /api/users/:address/data
 * @desc   Pseudonymize user data for GDPR deletion/admin retention
 */
router.delete('/:address/data', adminAuth, operationContext, exportController.deleteUserData);

export default router;
