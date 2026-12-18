import express from 'express';
import authController from '../controllers/authController.js';
import authMiddleware from '../middleware/auth.js';

const router = express.Router();

// Correlation only. Never use client-supplied metadata to authorise a request.
function context(req, source = req.body) {
  const id = (v) => typeof v === 'string' && v.length <= 128 && !/[\x00-\x1f]/.test(v)
    ? v : Number.isSafeInteger(v) ? v : null;
  return {
    asset: id(req.assetId ?? source?.assetId ?? source?.asset ?? req.get('x-asset-id')),
    fee: id(req.feeId ?? source?.feeId ?? source?.fee ?? req.get('x-fee-id')),
    tenant: id(req.tenantId ?? req.tenant?.id),
    settlement: id(req.settlementId ?? source?.settlementId ?? source?.settlement ?? req.get('x-settlement-id')),
  };
}

// Includes direct JSON failures from authentication middleware and the global timeout.
// Preserve successful payloads, HTTP status, lockout codes and timeout metadata.
router.use((req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.headersSent || res.destroyed) return res;
    const status = res.statusCode;
    if (status < 400 || typeof body?.error !== 'string') return json(body);

    const { error, code, ...extra } = body;
    const fields = context(req, req.body);
    const fallback = { 400: 'BAD_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN',
      404: 'NOT_FOUND', 429: 'TOO_MANY_REQUESTS', 500: 'INTERNAL_SERVER_ERROR',
      503: 'SERVICE_UNAVAILABLE', 504: 'GATEWAY_TIMEOUT' };
    const failure = code || fallback[status] || `HTTP_${status}`;
    const message = failure === 'DEPENDENCY_TIMEOUT' ? 'Dependency timed out.'
      : status >= 500 && code !== 'REQUEST_TIMEOUT' ? 'Internal server error' : error;
    req.log?.warn?.({ requestId: req.id, status, code: failure, ...fields }, 'Auth request failed');
    return json({ ...extra, error: { code: failure, message, fields } });
  };
  next();
});

// Errors use { error: { code, message, fields } }. Check session state before
// retrying an interrupted token rotation or revocation.

/** POST /api/auth/register — email/password user registration */
router.post('/register', authController.register);

/** POST /api/auth/login — email/password user login */
router.post('/login', authController.login);

/** POST /api/auth/nonce — request a challenge nonce */
router.post('/nonce', authController.getNonce);

/** POST /api/auth/verify — submit signed nonce, receive JWT */
router.post('/verify', authController.verifySignatureAndLogin);

/** POST /api/auth/refresh — refresh a valid JWT */
router.post('/refresh', authController.refreshToken);

/** POST /api/auth/logout */
router.post('/logout', authController.logout);

/** POST /api/auth/revoke-all — emergency revoke all user tokens */
router.post('/revoke-all', authMiddleware, authController.revokeAll);

/** Session management */
router.get('/sessions', authMiddleware, authController.listSessions);
router.delete('/sessions/:id', authMiddleware, authController.revokeSession);
router.delete('/sessions', authMiddleware, authController.revokeAllSessions);

// Express 5 forwards rejected handlers here. Never replay a write on timeout.
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.statusCode ?? err.status;
  const clientError = Number.isInteger(status) && status >= 400 && status < 500;
  const timeout = ['ETIMEDOUT', 'P1008', 'P2024'].includes(err.code) || status === 504;
  return res.status(timeout ? 504 : clientError ? status : 500).json({
    error: clientError ? (err.message || 'Invalid request') : 'Internal server error',
    code: timeout ? 'DEPENDENCY_TIMEOUT' : clientError ? err.code : 'INTERNAL_SERVER_ERROR',
  });
});

export default router;
