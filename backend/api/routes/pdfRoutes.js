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
import {
  generatePdf,
  signPdfHandler,
  validateEscrowId,
  validateSignPdf,
} from '../controllers/pdfController.js';

/**
 * Retry and timeout behavior
 *
 *   - Every request is bounded by PDF_REQUEST_TIMEOUT_MS (default 30000; values outside
 *     1000–120000 fall back to the default). On expiry the client gets 504 with
 *     `{ error: { code: 'PDF_TIMEOUT', message, retryable: true } }` and a `Retry-After`
 *     header (seconds, from PDF_RETRY_AFTER_SECONDS, default 5).
 *   - The server never retries internally. A timeout does not cancel the handler, so the
 *     outcome of the underlying generate/sign operation is unknown: clients should re-read
 *     the escrow's PDF state before repeating the request.
 *   - Validation and authorization failures (4xx) are final and must not be retried unchanged.
 */
function envInt(name, fallback, min, max) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function pdfTimeout(req, res, next) {
  const timeoutMs = envInt('PDF_REQUEST_TIMEOUT_MS', 30_000, 1_000, 120_000);
  const retryAfter = envInt('PDF_RETRY_AFTER_SECONDS', 5, 1, 3_600);
  const timer = setTimeout(() => {
    if (res.headersSent) return;
    res.set('Retry-After', String(retryAfter));
    res.status(504).json({
      error: {
        code: 'PDF_TIMEOUT',
        message: `PDF request timed out after ${timeoutMs}ms`,
        retryable: true,
      },
    });
  }, timeoutMs);
  timer.unref?.();
  res.on('finish', () => clearTimeout(timer));
  res.on('close', () => clearTimeout(timer));
  next();
}

const router = express.Router();
router.use(authMiddleware);
router.use(pdfTimeout);

router.post('/:id/generate-pdf', validateEscrowId, generatePdf);
router.post('/:id/sign-pdf', validateEscrowId, validateSignPdf, signPdfHandler);

export default router;
