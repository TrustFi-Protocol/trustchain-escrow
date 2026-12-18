/**
 * MFA Authentication Middleware
 *
 * Enforces multi-factor authentication for sensitive operations.
 * Validates that users have completed MFA verification before accessing
 * protected routes like admin panels and high-value operations.
 *
 * @module middleware/mfaAuth
 */

import jwt from 'jsonwebtoken';
import mfaService from '../../services/mfaService.js';
import cache from '../../lib/cache.js';
import * as metrics from '../../lib/metrics.js';
import { MFA_JWT_SECRET, JWT_ALGORITHM } from '../../config/secrets.js';

const MFA_SESSION_DURATION = 30 * 60 * 1000; // 30 minutes
const MFA_DEPENDENCY_TIMEOUT_MS = 2000;
const MFA_DEPENDENCY_MAX_ATTEMPTS = 2;
const MFA_DEPENDENCY_RETRY_DELAY_MS = 50;

function extractTrustFiContext(req) {
  const body = req.body ?? {};
  const params = req.params ?? {};
  const headers = req.headers ?? {};
  const normalize = (value) =>
    value === null || value === undefined || value === '' ? 'unknown' : String(value);

  return {
    asset: normalize(
      body.asset ??
        body.assetId ??
        body.assetCode ??
        params.asset ??
        headers['x-trustfi-asset'] ??
        headers['x-asset-code'],
    ),
    fee: normalize(
      body.fee ??
        body.feeId ??
        body.feeAmount ??
        params.fee ??
        headers['x-trustfi-fee'] ??
        headers['x-fee-amount'],
    ),
    tenant: normalize(
      req.tenant?.id ??
        body.tenantId ??
        params.tenantId ??
        headers['x-trustfi-tenant'] ??
        headers['x-tenant-id'] ??
        req.user?.tenantId,
    ),
    settlement: normalize(
      body.settlementId ??
        params.settlementId ??
        headers['x-trustfi-settlement'] ??
        req.settlementId,
    ),
  };
}

function recordMfaDependencyTimeout(context, dependency, operation, durationMs) {
  const labels = { dependency, operation, ...context };
  metrics.dependencyTimeoutsTotal?.inc(labels);
  metrics.dependencyTimeoutDuration?.observe(labels, durationMs);
}

function recordMfaDependencyReconciliation(context, dependency, operation, outcome) {
  metrics.dependencyTimeoutReconciliationsTotal?.inc({
    dependency,
    operation,
    outcome,
    ...context,
  });
}

function recordMfaDependencyFailure(context, dependency, operation, outcome) {
  metrics.dependencyFailuresTotal?.inc({
    dependency,
    operation,
    outcome,
    ...context,
  });
}

function withTimeout(operation, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`MFA dependency timed out after ${timeoutMs}ms`);
      error.code = 'MFA_DEPENDENCY_TIMEOUT';
      error.isTimeout = true;
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });

  return Promise.race([Promise.resolve().then(operation), timeout]).finally(() =>
    clearTimeout(timer),
  );
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

async function runMfaDependency(operation, dependency, operationName, context) {
  let lastError;

  for (let attempt = 1; attempt <= MFA_DEPENDENCY_MAX_ATTEMPTS; attempt += 1) {
    const startedAt = Date.now();
    try {
      const result = await withTimeout(operation, MFA_DEPENDENCY_TIMEOUT_MS);
      if (attempt > 1) {
        recordMfaDependencyReconciliation(context, dependency, operationName, 'recovered');
        console.warn('[MFA Middleware] Dependency timeout recovered', {
          dependency,
          operation: operationName,
          attempt,
          ...context,
        });
      }
      return result;
    } catch (error) {
      lastError = error;
      const timedOut = error?.isTimeout || error?.code === 'MFA_DEPENDENCY_TIMEOUT';
      if (timedOut) {
        recordMfaDependencyTimeout(
          context,
          dependency,
          operationName,
          Date.now() - startedAt,
        );
      }

      if (!timedOut || attempt === MFA_DEPENDENCY_MAX_ATTEMPTS) break;
      await delay(MFA_DEPENDENCY_RETRY_DELAY_MS);
    }
  }

  const timedOut = lastError?.isTimeout || lastError?.code === 'MFA_DEPENDENCY_TIMEOUT';
  recordMfaDependencyFailure(context, dependency, operationName, timedOut ? 'timeout' : 'error');
  if (timedOut) {
    recordMfaDependencyReconciliation(
      context,
      dependency,
      operationName,
      'pending_reconciliation',
    );
  }

  const failure = new Error(`MFA ${dependency} ${operationName} failed`);
  failure.code = lastError?.code ?? 'MFA_DEPENDENCY_FAILED';
  failure.dependency = dependency;
  failure.operation = operationName;
  failure.context = context;
  failure.reconciliationStatus = 'pending_reconciliation';
  failure.cause = lastError;
  throw failure;
}

function dependencyErrorResponse(error) {
  const response = { error: 'Internal server error during MFA verification' };
  if (error?.context) {
    response.context = error.context;
    response.reconciliationStatus = error.reconciliationStatus;
  }
  return response;
}

/**
 * Middleware to require MFA verification for sensitive operations
 *
 * Usage:
 *   router.post('/admin/users/:id/ban', authMiddleware, requireMfa, adminController.banUser)
 *   router.patch('/admin/settings', authMiddleware, requireMfa, adminController.updateSettings)
 */
export async function requireMfa(req, res, next) {
  const context = extractTrustFiContext(req);
  try {
    // User must be authenticated first
    if (!req.user || !req.user.address) {
      return res.status(401).json({
        error: 'Authentication required',
        mfaRequired: false,
      });
    }

    // Get user from database to check MFA status
    const userId = req.user.userId || req.user.id;
    const tenantId = req.tenant?.id || req.user.tenantId;

    if (!userId) {
      return res.status(401).json({
        error: 'User ID not found in token',
        mfaRequired: false,
      });
    }

    // Check if user requires MFA
    const mfaRequired = await runMfaDependency(
      () => mfaService.requiresMfa(userId, tenantId),
      'mfaService',
      'requires_mfa',
      context,
    );

    if (!mfaRequired) {
      // MFA not required for this user, proceed
      return next();
    }

    // Check if user has completed MFA in this session
    const mfaSessionKey = `mfa:session:${userId}`;
    const mfaSession = await runMfaDependency(
      () => cache.get(mfaSessionKey),
      'cache',
      'get_session',
      context,
    );

    if (mfaSession && mfaSession.verified) {
      // Valid MFA session exists, extend it
      await runMfaDependency(
        () => cache.set(mfaSessionKey, mfaSession, MFA_SESSION_DURATION / 1000),
        'cache',
        'set_session',
        context,
      );
      return next();
    }

    // Check for MFA token in header
    const mfaToken = req.headers['x-mfa-token'];

    if (!mfaToken) {
      return res.status(403).json({
        error: 'MFA verification required',
        mfaRequired: true,
        message:
          'This operation requires multi-factor authentication. Please complete MFA verification.',
      });
    }

    // Verify MFA token
    let mfaPayload;
    try {
      mfaPayload = jwt.verify(mfaToken, MFA_JWT_SECRET, { algorithms: [JWT_ALGORITHM] });
    } catch (err) {
      return res.status(403).json({
        error: 'Invalid or expired MFA token',
        mfaRequired: true,
        message: 'Your MFA session has expired. Please verify again.',
      });
    }

    // Validate MFA token matches user
    if (mfaPayload.userId !== userId || mfaPayload.type !== 'mfa') {
      return res.status(403).json({
        error: 'Invalid MFA token',
        mfaRequired: true,
      });
    }

    // Create MFA session
    await runMfaDependency(
      () =>
        cache.set(
          mfaSessionKey,
          {
            verified: true,
            userId,
            tenantId,
            method: mfaPayload.method,
            verifiedAt: new Date().toISOString(),
          },
          MFA_SESSION_DURATION / 1000,
        ),
      'cache',
      'set_session',
      context,
    );

    // Attach MFA info to request
    req.mfaVerified = true;
    req.mfaMethod = mfaPayload.method;

    next();
  } catch (error) {
    console.error('[MFA Middleware] Error:', {
      message: error.message,
      code: error.code,
      dependency: error.dependency,
      operation: error.operation,
      reconciliationStatus: error.reconciliationStatus,
      context: error.context ?? context,
    });
    return res.status(500).json(dependencyErrorResponse(error));
  }
}

/**
 * Middleware to require MFA for high-value wallet operations
 *
 * Usage:
 *   router.post('/escrow/:id/release', authMiddleware, requireMfaForHighValue, escrowController.release)
 */
export async function requireMfaForHighValue(req, res, next) {
  try {
    const amount = req.body?.amount || req.params?.amount || 0;
    const threshold = parseFloat(process.env.MFA_HIGH_VALUE_THRESHOLD || '10000');

    // If amount is below threshold, skip MFA
    if (parseFloat(amount) < threshold) {
      return next();
    }

    // Otherwise, require MFA
    return requireMfa(req, res, next);
  } catch (error) {
    console.error('[MFA High Value Middleware] Error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
}

/**
 * Middleware to check if user has MFA enabled (informational only)
 * Adds req.mfaEnabled flag but doesn't block access
 */
export async function checkMfaStatus(req, res, next) {
  const context = extractTrustFiContext(req);
  try {
    if (!req.user || !req.user.userId) {
      req.mfaEnabled = false;
      return next();
    }

    const userId = req.user.userId || req.user.id;
    const tenantId = req.tenant?.id || req.user.tenantId;

    const mfaRequired = await runMfaDependency(
      () => mfaService.requiresMfa(userId, tenantId),
      'mfaService',
      'requires_mfa',
      context,
    );
    req.mfaEnabled = mfaRequired;

    next();
  } catch (error) {
    console.error('[MFA Status Check] Error:', {
      message: error.message,
      code: error.code,
      dependency: error.dependency,
      operation: error.operation,
      reconciliationStatus: error.reconciliationStatus,
      context: error.context ?? context,
    });
    req.mfaEnabled = false;
    next();
  }
}

/**
 * Generate MFA token after successful verification
 * This token is used in the x-mfa-token header for subsequent requests
 */
export function generateMfaToken(userId, tenantId, method) {
  return jwt.sign(
    {
      userId,
      tenantId,
      method,
      type: 'mfa',
      iat: Math.floor(Date.now() / 1000),
    },
    MFA_JWT_SECRET,
    { algorithm: JWT_ALGORITHM, expiresIn: '30m' }, // MFA token valid for 30 minutes
  );
}

export default {
  requireMfa,
  requireMfaForHighValue,
  checkMfaStatus,
  generateMfaToken,
};
