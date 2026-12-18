/**
 * PDF Routes
 *
 * Mounted at /api/escrows (alongside existing escrow routes).
 *
 * POST /api/escrows/:id/generate-pdf  — generate & store contract PDF
 * POST /api/escrows/:id/sign-pdf      — record cryptographic wallet signature
 */

import express from 'express';
import authMiddleware from '../middleware/auth.js';
import { pdfRouteRequestsTotal, pdfRouteDurationMs } from '../../lib/metrics.js';
import { createModuleLogger } from '../../config/logger.js';
import {
  generatePdf,
  signPdfHandler,
  validateEscrowId,
  validateSignPdf,
} from '../controllers/pdfController.js';

const router = express.Router();
const log = createModuleLogger('pdfRoutes');

/**
 * Structured metrics for PDF generation/signing. Outcome is `success`, `client_error`,
 * `error` or `timeout` (request closed before a response was sent). Failed and timed-out
 * requests also emit a structured log line that keeps escrow, tenant and request ids together.
 */
router.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  const tenant = req.tenant?.slug ?? '_global';
  let responded = false;

  const record = (outcome) => {
    const labels = { route: `${req.baseUrl}${req.route?.path ?? '(unmatched)'}`, tenant, outcome };
    pdfRouteRequestsTotal.inc(labels);
    pdfRouteDurationMs.observe(labels, Number(process.hrtime.bigint() - startedAt) / 1e6);
    if (outcome === 'error' || outcome === 'timeout') {
      log.warn({
        message: 'pdf_route_failure',
        outcome,
        route: labels.route,
        escrowId: req.params?.id,
        tenant,
        requestId: req.id,
        statusCode: res.statusCode,
      });
    }
  };

  res.on('finish', () => {
    responded = true;
    const status = res.statusCode;
    record(status >= 500 ? 'error' : status >= 400 ? 'client_error' : 'success');
  });
  res.on('close', () => {
    if (!responded) record('timeout');
  });
  next();
});

router.use(authMiddleware);

router.post('/:id/generate-pdf', validateEscrowId, generatePdf);
router.post('/:id/sign-pdf', validateEscrowId, validateSignPdf, signPdfHandler);

export default router;
