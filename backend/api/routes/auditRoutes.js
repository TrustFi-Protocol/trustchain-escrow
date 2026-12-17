/**
 * Audit Routes
 *
 * Provides search and export endpoints for the audit log.
 * All routes require admin authentication.
 *
 * Cache invalidation: audit data is append-only and must always reflect the
 * latest settlement/reconciliation state, so responses are never cached
 * (`Cache-Control: no-store`). Failed requests are safe to retry.
 *
 * @module routes/auditRoutes
 */

import express from 'express';
import adminAuth from '../middleware/adminAuth.js';
import auditService from '../../services/auditService.js';

const router = express.Router();
router.use(adminAuth);
router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

/**
 * @route  GET /api/audit
 * @desc   Search audit logs with optional filters and pagination.
 * @query  category, action, actor, resourceId, from (ISO), to (ISO), page, limit
 */
router.get('/', async (req, res) => {
  try {
    const result = await auditService.search(req.query);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * @route  GET /api/audit/export
 * @desc   Export audit logs as a CSV file (max 10 000 rows).
 * @query  category, action, actor, resourceId, from (ISO), to (ISO)
 */
router.get('/export', async (req, res) => {
  try {
    const csv = await auditService.exportCsv(req.query);
    const filename = `audit-export-${Date.now()}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

export default router;
