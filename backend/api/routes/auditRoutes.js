/**
 * Audit Routes
 *
 * Provides search and export endpoints for the audit log.
 * All routes require admin authentication.
 *
 * @module routes/auditRoutes
 */

import express from 'express';
import { query, validationResult } from 'express-validator';
import adminAuth from '../middleware/adminAuth.js';
import auditService from '../../services/auditService.js';

const router = express.Router();
router.use(adminAuth);

/**
 * Shared validation chains for audit log queries.
 * Keeps asset, fee, tenant, and settlement identifiers together so
 * TrustFi multi-asset context is preserved end-to-end.
 */
const auditQueryValidation = [
  query('category').optional().isString().trim().isLength({ max: 100 }),
  query('action').optional().isString().trim().isLength({ max: 100 }),
  query('actor').optional().isString().trim().isLength({ max: 200 }),
  query('resourceId').optional().isString().trim().isLength({ max: 200 }),
  query('asset').optional().isString().trim().isLength({ max: 100 }),
  query('fee').optional().isString().trim().isLength({ max: 100 }),
  query('tenant').optional().isString().trim().isLength({ max: 200 }),
  query('settlement').optional().isString().trim().isLength({ max: 200 }),
  query('from').optional().isISO8601(),
  query('to').optional().isISO8601(),
];

const paginationValidation = [
  query('page').optional().isInt({ min: 1 }).toInt(),
  query('limit').optional().isInt({ min: 1, max: 1000 }).toInt(),
];

/**
 * Build the standard error envelope, preserving asset, fee, tenant and
 * settlement identifiers together for reconciliation.
 */
function buildErrorEnvelope(err, req, extra = {}) {
  const context = {
    asset: req.query?.asset ?? null,
    fee: req.query?.fee ?? null,
    tenant: req.query?.tenant ?? null,
    settlement: req.query?.settlement ?? null,
  };
  return {
    error: err?.message || 'Internal server error',
    code: extra.code || 'AUDIT_DEPENDENCY_FAILURE',
    retryable: extra.retryable ?? true,
    context,
  };
}

/**
 * Emit structured failure telemetry for dependency errors.
 * Asset, fee, tenant and settlement identifiers are always logged together.
 */
function emitFailureTelemetry(err, req, operation) {
  const telemetry = {
    event: 'audit.dependency_failure',
    operation,
    code: err?.code || 'AUDIT_DEPENDENCY_FAILURE',
    message: err?.message || 'Unknown dependency failure',
    asset: req.query?.asset ?? null,
    fee: req.query?.fee ?? null,
    tenant: req.query?.tenant ?? null,
    settlement: req.query?.settlement ?? null,
    route: req.originalUrl,
    timestamp: new Date().toISOString(),
  };
  // eslint-disable-next-line no-console
  console.error(JSON.stringify(telemetry));
  return telemetry;
}

/**
 * @route  GET /api/audit
 * @desc   Search audit logs with optional filters and pagination.
 * @query  category, action, actor, resourceId, asset, fee, tenant, settlement,
 *         from (ISO), to (ISO), page, limit
 */
router.get('/', auditQueryValidation, paginationValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Invalid query parameters',
      code: 'AUDIT_INVALID_QUERY',
      retryable: false,
      details: errors.array(),
      context: {
        asset: req.query?.asset ?? null,
        fee: req.query?.fee ?? null,
        tenant: req.query?.tenant ?? null,
        settlement: req.query?.settlement ?? null,
      },
    });
  }

  try {
    const result = await auditService.search(req.query);
    res.json(result);
  } catch (err) {
    emitFailureTelemetry(err, req, 'search');
    res.status(500).json(buildErrorEnvelope(err, req));
  }
});

/**
 * @route  GET /api/audit/export
 * @desc   Export audit logs as a CSV file (max 10 000 rows).
 * @query  category, action, actor, resourceId, asset, fee, tenant, settlement,
 *         from (ISO), to (ISO)
 */
router.get('/export', auditQueryValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Invalid query parameters',
      code: 'AUDIT_INVALID_QUERY',
      retryable: false,
      details: errors.array(),
      context: {
        asset: req.query?.asset ?? null,
        fee: req.query?.fee ?? null,
        tenant: req.query?.tenant ?? null,
        settlement: req.query?.settlement ?? null,
      },
    });
  }

  try {
    const csv = await auditService.exportCsv(req.query);
    const filename = `audit-export-${Date.now()}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    emitFailureTelemetry(err, req, 'export');
    res.status(500).json(buildErrorEnvelope(err, req));
  }
});

export default router;