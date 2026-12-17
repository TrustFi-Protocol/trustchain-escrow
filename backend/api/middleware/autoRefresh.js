/**
 * Auto-Refresh Middleware
 *
 * Automatically refreshes access tokens when they're close to expiring.
 * Provides seamless UX without requiring manual token refresh.
 *
 * TrustFi fee reconciliation contract for in-flight refreshes:
 * - Timeout: each `refreshTokenService.rotateRefreshToken` attempt is bounded by
 *   `refreshTimeoutMs` (default 5000ms). A timed-out attempt is treated as a
 *   transient dependency failure.
 * - Retry: transient failures are retried up to `maxRefreshRetries` times
 *   (default 2) with exponential backoff starting at `retryBaseDelayMs`
 *   (default 100ms), capped at `retryMaxDelayMs` (default 1000ms).
 * - Reconciliation: on timeout or retry exhaustion the middleware leaves the
 *   existing valid token state intact (no header/cookie mutation, original
 *   Authorization header preserved) and surfaces the failure by forwarding an
 *   error carrying the correlated context (asset, fee, tenant, settlement
 *   identifiers) via the existing error convention (`next(error)`), rather than
 *   silently dropping it.
 * - Context: every log entry and forwarded error carries the same correlated
 *   context object so asset, fee, tenant and settlement identifiers stay
 *   together.
 */

import jwt from 'jsonwebtoken';
import refreshTokenService from '../../services/refreshTokenService.js';
import cookieUtils from '../../lib/cookieUtils.js';

const REFRESH_THRESHOLD_MS = 2 * 60 * 1000; // 2 minutes before expiry
const DEFAULT_REFRESH_TIMEOUT_MS = 5000;
const DEFAULT_MAX_REFRESH_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;
const DEFAULT_RETRY_MAX_DELAY_MS = 1000;

/**
 * Build the correlated TrustFi context attached to logs and errors.
 * Asset, fee, tenant and settlement identifiers are always kept together.
 * @param {object} req - Express request
 * @param {object} decoded - Decoded JWT payload
 * @returns {object} correlated context
 */
function buildRefreshContext(req, decoded = {}) {
  const source = {
    ...(req.body || {}),
    ...(req.headers || {}),
    ...(decoded || {}),
  };

  return {
    asset: source.asset || source.assetId || source.assetCode || null,
    fee: source.fee || source.feeId || source.feeAmount || null,
    tenant: source.tenant || source.tenantId || source.organizationId || null,
    settlement: source.settlement || source.settlementId || source.settlementRef || null,
    userId: decoded.userId || null,
  };
}

/**
 * Determine whether an error is a transient dependency failure worth retrying.
 * @param {Error} error
 * @returns {boolean}
 */
function isTransientRefreshError(error) {
  if (!error) return false;
  if (error.code === 'REFRESH_TIMEOUT' || error.code === 'ETIMEDOUT') return true;
  if (error.transient === true) return true;
  const message = String(error.message || '').toLowerCase();
  return (
    message.includes('timeout') ||
    message.includes('timed out') ||
    message.includes('econnreset') ||
    message.includes('econnrefused') ||
    message.includes('temporarily unavailable') ||
    message.includes('service unavailable')
  );
}

/**
 * Run a promise with a hard timeout.
 * @param {Promise} promise
 * @param {number} timeoutMs
 * @returns {Promise}
 */
function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Refresh token rotation timed out after ${timeoutMs}ms`);
      err.code = 'REFRESH_TIMEOUT';
      err.transient = true;
      reject(err);
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Sleep helper for retry backoff.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Middleware to auto-refresh access tokens
 * @param {object} options - Configuration options
 * @returns {function} Express middleware function
 */
function autoRefreshMiddleware(options = {}) {
  const {
    enableCookieRefresh = true,
    enableHeaderRefresh = true,
    refreshThreshold = REFRESH_THRESHOLD_MS,
    refreshTimeoutMs = DEFAULT_REFRESH_TIMEOUT_MS,
    maxRefreshRetries = DEFAULT_MAX_REFRESH_RETRIES,
    retryBaseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
    retryMaxDelayMs = DEFAULT_RETRY_MAX_DELAY_MS,
  } = options;

  return async (req, res, next) => {
    const authHeader = req.header('Authorization');

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next();
    }

    const token = authHeader.split(' ')[1];
    let decoded = null;
    let context = null;

    try {
      // Decode token without verification to check expiry
      decoded = jwt.decode(token);

      if (!decoded || !decoded.exp) {
        return next();
      }

      const timeUntilExpiry = decoded.exp * 1000 - Date.now();

      // Only refresh if token is close to expiring
      if (timeUntilExpiry > refreshThreshold) {
        return next();
      }

      // Try to get refresh token from cookie or body
      let refreshToken = null;

      if (enableCookieRefresh) {
        refreshToken = cookieUtils.getRefreshTokenFromCookie(req);
      }

      if (!refreshToken && enableHeaderRefresh && req.body.refreshToken) {
        refreshToken = req.body.refreshToken;
      }

      if (!refreshToken) {
        return next();
      }

      context = buildRefreshContext(req, decoded);

      // Attempt to refresh the token
      const deviceInfo = {
        type: 'auto_refresh',
        originalUserAgent: req.get('User-Agent'),
      };

      let newTokens = null;
      let lastError = null;
      const attempts = Math.max(0, maxRefreshRetries) + 1;

      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
          newTokens = await withTimeout(
            refreshTokenService.rotateRefreshToken(
              refreshToken,
              deviceInfo,
              req.ip,
              req.get('User-Agent'),
            ),
            refreshTimeoutMs,
          );
          lastError = null;
          break;
        } catch (attemptError) {
          lastError = attemptError;
          const transient = isTransientRefreshError(attemptError);

          console.warn('[AutoRefresh] Refresh attempt failed', {
            attempt,
            attempts,
            transient,
            error: attemptError.message,
            context,
          });

          if (!transient || attempt === attempts) {
            break;
          }

          const backoff = Math.min(
            retryBaseDelayMs * 2 ** (attempt - 1),
            retryMaxDelayMs,
          );
          await delay(backoff);
        }
      }

      if (lastError || !newTokens) {
        // Reconciliation: leave existing valid token state intact and surface
        // the failure through the existing error convention.
        const reconciliationError = lastError || new Error('Refresh token rotation failed');
        reconciliationError.context = context;
        reconciliationError.reconciled = true;
        reconciliationError.code = reconciliationError.code || 'REFRESH_RECONCILIATION_FAILED';
        console.error('[AutoRefresh] Refresh failed after retries; preserving existing token state', {
          error: reconciliationError.message,
          code: reconciliationError.code,
          context,
        });
        return next(reconciliationError);
      }

      // Set new access token in response header
      res.setHeader('X-New-Access-Token', newTokens.accessToken);

      // Optionally set new refresh token in cookie
      if (enableCookieRefresh) {
        cookieUtils.setRefreshTokenCookie(res, newTokens.refreshToken);
      }

      // Update the authorization header for downstream middleware
      req.headers.authorization = `Bearer ${newTokens.accessToken}`;

      console.log(`[AutoRefresh] Token refreshed for user ${decoded.userId}`, { context });
    } catch (error) {
      // Reconciliation: leave existing valid token state intact and surface the
      // failure with correlated context rather than silently dropping it.
      const reconciliationError = error;
      reconciliationError.context = context || buildRefreshContext(req, decoded || {});
      reconciliationError.reconciled = true;
      console.error('[AutoRefresh] Unexpected refresh failure; preserving existing token state', {
        error: reconciliationError.message,
        context: reconciliationError.context,
      });
      return next(reconciliationError);
    }

    next();
  };
}

/**
 * Middleware to handle token refresh errors gracefully
 */
function refreshErrorHandler() {
  return (err, req, res, next) => {
    if (err.name === 'TokenExpiredError') {
      // Check if we have a refresh token available
      const refreshToken = cookieUtils.getRefreshTokenFromCookie(req) || req.body.refreshToken;

      if (refreshToken) {
        return res.status(401).json({
          error: 'Access token expired',
          requiresRefresh: true,
          message: 'Please refresh your token',
        });
      }
    }

    next(err);
  };
}

/**
 * Helper function to check if token refresh is needed
 * @param {string} token - JWT token
 * @param {number} threshold - Time threshold in milliseconds
 * @returns {boolean} Whether refresh is needed
 */
function needsRefresh(token, threshold = REFRESH_THRESHOLD_MS) {
  try {
    const decoded = jwt.decode(token);
    if (!decoded || !decoded.exp) {
      return false;
    }

    const timeUntilExpiry = decoded.exp * 1000 - Date.now();
    return timeUntilExpiry <= threshold;
  } catch {
    return false;
  }
}

/**
 * Express route to handle explicit token refresh requests
 */
function createRefreshRoute() {
  return async (req, res) => {
    try {
      const { refreshToken } = req.body;

      if (!refreshToken) {
        return res.status(400).json({ error: 'Refresh token is required' });
      }

      const deviceInfo = {
        type: 'explicit_refresh',
        userAgent: req.get('User-Agent'),
      };

      const tokens = await refreshTokenService.rotateRefreshToken(
        refreshToken,
        deviceInfo,
        req.ip,
        req.get('User-Agent'),
      );

      // Set new refresh token in cookie if requested
      if (req.body.useCookie) {
        cookieUtils.setRefreshTokenCookie(res, tokens.refreshToken);
      }

      res.json({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
      });
    } catch (error) {
      console.error('[RefreshRoute] Error:', error.message);

      if (error.message.includes('blacklisted')) {
        return res.status(403).json({ error: 'Token has been revoked' });
      }
      if (error.message.includes('Invalid') || error.message.includes('expired')) {
        return res.status(403).json({ error: 'Invalid refresh token' });
      }

      res.status(500).json({ error: 'Internal server error' });
    }
  };
}

export default {
  autoRefreshMiddleware,
  refreshErrorHandler,
  needsRefresh,
  createRefreshRoute,
  REFRESH_THRESHOLD_MS,
  DEFAULT_REFRESH_TIMEOUT_MS,
  DEFAULT_MAX_REFRESH_RETRIES,
  buildRefreshContext,
};
