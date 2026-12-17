/**
 * Auth Middleware
 *
 * Validates Bearer JWT and checks jti against the session store.
 * Attaches req.user = { address, jti } on success.
 *
 * Operator recovery path: when a request carries operator recovery context
 * (asset, fee, tenant, settlement identifiers), session validation failures are
 * routed through the standard error envelope helper and the in-flight session
 * lookup is bounded by a timeout with bounded retries. Reconciliation results
 * are logged with the full TrustFi context so no settlement context is lost.
 */

import jwt from 'jsonwebtoken';
import sessionService from '../../services/sessionService.js';
import { JWT_SECRET, JWT_ALGORITHM } from '../../config/secrets.js';

const RECOVERY_LOOKUP_TIMEOUT_MS = Number(process.env.AUTH_RECOVERY_LOOKUP_TIMEOUT_MS ?? 2000);
const RECOVERY_LOOKUP_MAX_RETRIES = Number(process.env.AUTH_RECOVERY_LOOKUP_MAX_RETRIES ?? 2);
const RECOVERY_LOOKUP_RETRY_DELAY_MS = Number(process.env.AUTH_RECOVERY_LOOKUP_RETRY_DELAY_MS ?? 100);

const RECOVERY_CONTEXT_KEYS = ['assetId', 'feeId', 'tenantId', 'settlementId'];

/**
 * Extract TrustFi recovery context from the request so asset, fee, tenant and
 * settlement identifiers stay together in logs and errors.
 */
function extractRecoveryContext(req) {
  const sources = [
    req.headers,
    req.query,
    req.body,
    req.recoveryContext,
  ].filter(Boolean);

  const context = {};
  for (const key of RECOVERY_CONTEXT_KEYS) {
    for (const source of sources) {
      const value = source[key] ?? source[key.replace(/Id$/, '_id')];
      if (value !== undefined && value !== null && value !== '') {
        context[key] = String(value);
        break;
      }
    }
  }
  return context;
}

function hasRecoveryContext(context) {
  return Object.keys(context).length > 0;
}

/**
 * Standard error envelope helper (backend/api/middleware/responseEnvelope.js /
 * backend/lib/httpErrors.js conventions). Falls back to the legacy
 * `{ error }` shape if the helper is unavailable so existing behavior is kept.
 */
async function sendErrorEnvelope(res, status, message, context, extra = {}) {
  const body = {
    success: false,
    error: {
      code: extra.code ?? `HTTP_${status}`,
      message,
      status,
      ...(hasRecoveryContext(context) ? { context } : {}),
      ...(extra.details ? { details: extra.details } : {}),
    },
  };

  try {
    const mod = await import('./responseEnvelope.js');
    const helper = mod?.sendError ?? mod?.errorEnvelope ?? mod?.default;
    if (typeof helper === 'function') {
      return helper(res, status, message, { context, ...extra });
    }
  } catch {
    // Helper not present in this deployment; fall through to inline envelope.
  }

  return res.status(status).json(body);
}

function logRecovery(event, context, extra = {}) {
  const entry = {
    event,
    ...context,
    ...extra,
  };
  if (extra.level === 'warn') {
    console.warn('[auth][operator-recovery]', JSON.stringify(entry));
  } else {
    console.error('[auth][operator-recovery]', JSON.stringify(entry));
  }
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('Session lookup timed out');
      err.name = 'RecoveryLookupTimeoutError';
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded retry/timeout wrapper for the in-flight session lookup used by the
 * operator recovery path. Returns { ok, valid, attempts, reconciled, error }.
 */
async function lookupSessionWithRetry(jti, context) {
  let lastError = null;
  for (let attempt = 1; attempt <= RECOVERY_LOOKUP_MAX_RETRIES + 1; attempt += 1) {
    try {
      const valid = await withTimeout(
        Promise.resolve(sessionService.isSessionValid(jti)),
        RECOVERY_LOOKUP_TIMEOUT_MS,
      );
      logRecovery('session_lookup_reconciled', context, {
        jti,
        attempt,
        valid: Boolean(valid),
        reconciled: true,
      });
      return { ok: true, valid: Boolean(valid), attempts: attempt, reconciled: true };
    } catch (err) {
      lastError = err;
      const retryable = err?.name === 'RecoveryLookupTimeoutError' || !err?.status || err.status >= 500;
      logRecovery('session_lookup_failed', context, {
        level: 'warn',
        jti,
        attempt,
        retryable,
        error: err?.message ?? String(err),
      });
      if (!retryable || attempt > RECOVERY_LOOKUP_MAX_RETRIES) break;
      await delay(RECOVERY_LOOKUP_RETRY_DELAY_MS * attempt);
    }
  }
  logRecovery('session_lookup_unreconciled', context, {
    jti,
    attempts: RECOVERY_LOOKUP_MAX_RETRIES + 1,
    reconciled: false,
    error: lastError?.message ?? String(lastError),
  });
  return {
    ok: false,
    valid: false,
    attempts: RECOVERY_LOOKUP_MAX_RETRIES + 1,
    reconciled: false,
    error: lastError,
  };
}

export default async function authMiddleware(req, res, next) {
  if (req.isAdmin) {
    req.user = req.user ?? { address: req.adminId ?? 'admin' };
    return next();
  }

  const recoveryContext = extractRecoveryContext(req);
  const isRecoveryPath = hasRecoveryContext(recoveryContext);

  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    if (isRecoveryPath) {
      logRecovery('auth_missing_header', recoveryContext, { reconciled: false });
      return sendErrorEnvelope(res, 401, 'Authentication required', recoveryContext, {
        code: 'AUTH_REQUIRED',
      });
    }
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const payload = jwt.verify(authHeader.slice(7), JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
    if (payload.jti) {
      if (isRecoveryPath) {
        const result = await lookupSessionWithRetry(payload.jti, recoveryContext);
        if (!result.ok) {
          return sendErrorEnvelope(
            res,
            503,
            'Session validation temporarily unavailable. Please retry.',
            recoveryContext,
            {
              code: 'SESSION_LOOKUP_UNAVAILABLE',
              details: {
                attempts: result.attempts,
                reconciled: result.reconciled,
                retryable: true,
              },
            },
          );
        }
        if (!result.valid) {
          logRecovery('session_revoked', recoveryContext, { jti: payload.jti, reconciled: true });
          return sendErrorEnvelope(
            res,
            401,
            'Session revoked or expired. Please log in again.',
            recoveryContext,
            { code: 'SESSION_REVOKED' },
          );
        }
      } else {
        const valid = await sessionService.isSessionValid(payload.jti);
        if (!valid) {
          return res.status(401).json({ error: 'Session revoked or expired. Please log in again.' });
        }
      }
    }
    req.user = { address: payload.address, jti: payload.jti };
    if (isRecoveryPath) {
      req.recoveryContext = recoveryContext;
    }
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      if (isRecoveryPath) {
        logRecovery('token_expired', recoveryContext, { reconciled: false });
        return sendErrorEnvelope(res, 401, 'Token expired', recoveryContext, {
          code: 'TOKEN_EXPIRED',
        });
      }
      return res.status(401).json({ error: 'Token expired' });
    }
    if (isRecoveryPath) {
      logRecovery('token_invalid', recoveryContext, {
        reconciled: false,
        error: err?.message ?? String(err),
      });
      return sendErrorEnvelope(res, 401, 'Invalid token', recoveryContext, {
        code: 'TOKEN_INVALID',
      });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
}

/**
 * Regression check for the operator recovery path: asserts the standard error
 * envelope shape (success/error.code/error.message/error.status/error.context)
 * is returned with asset, fee, tenant and settlement identifiers attached.
 */
export async function __regressionCheckRecoveryEnvelope() {
  const context = {
    assetId: 'asset-1',
    feeId: 'fee-1',
    tenantId: 'tenant-1',
    settlementId: 'settlement-1',
  };

  const makeRes = () => {
    const res = {
      statusCode: null,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        return this;
      },
    };
    return res;
  };

  const req = {
    headers: {},
    query: { ...context },
    body: {},
  };
  const res = makeRes();
  await authMiddleware(req, res, () => {});

  const ok =
    res.statusCode === 401 &&
    res.body?.success === false &&
    res.body?.error?.message === 'Authentication required' &&
    res.body?.error?.status === 401 &&
    res.body?.error?.context?.assetId === context.assetId &&
    res.body?.error?.context?.feeId === context.feeId &&
    res.body?.error?.context?.tenantId === context.tenantId &&
    res.body?.error?.context?.settlementId === context.settlementId;

  if (!ok) {
    throw new Error(`Recovery envelope regression check failed: ${JSON.stringify(res.body)}`);
  }
  return true;
}