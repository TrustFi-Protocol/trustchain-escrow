/**
 * Database Retry and Reconnection Utilities
 *
 * Provides retry logic for transient database errors and enhanced error handling.
 * Integrates with the circuit breaker to stop retrying when a dependency is
 * confirmed unhealthy, preventing cascading failures.
 */

import { createModuleLogger } from '../config/logger.js';
import { dbConnectionErrorsTotal } from './metrics.js';
import { getBreaker, CircuitOpenError } from './circuitBreaker.js';

const log = createModuleLogger('lib.retryUtils');

const RETRY_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
const RETRY_BACKOFF_MULTIPLIER = 2;

/**
 * Retry configuration for database operations
 */
export const retryConfig = {
  attempts: RETRY_ATTEMPTS,
  delay: RETRY_DELAY_MS,
  backoff: RETRY_BACKOFF_MULTIPLIER,
};

/**
 * Check if an error is retryable (transient)
 * @param {Error} error - Database error
 * @returns {boolean} True if error is retryable
 */
export function isRetryableError(error) {
  // Prisma error codes that are typically transient
  const retryableCodes = [
    'P1001', // Can't reach database server
    'P1008', // Operations timed out
    'P1017', // Server has closed the connection
    'P2028', // Transaction API error (connection issues)
  ];

  // PostgreSQL error codes that are transient
  const retryablePgCodes = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND'];

  return (
    retryableCodes.includes(error.code) ||
    retryablePgCodes.includes(error.code) ||
    error.message?.includes('connection') ||
    error.message?.includes('timeout')
  );
}

/**
 * Retry a database operation with exponential backoff, guarded by a circuit breaker.
 *
 * The circuit breaker ("database") opens after 5 failures within a 10 s window.
 * When open, this function rejects immediately with a CircuitOpenError — no
 * retries are attempted, preventing connection pool exhaustion during outages.
 *
 * @param {Function} operation - Async operation to retry
 * @param {Object} config - Retry configuration
 * @returns {Promise} Operation result
 */
export async function retryDatabaseOperation(operation, config = retryConfig, context = null) {
  const breaker = getBreaker('database', {
    failureThreshold: 5,
    successThreshold: 2,
    timeout: 30_000,
    windowSize: 10_000,
  });

  // Fail fast if the circuit is open — no point retrying
  if (breaker.state === 'OPEN') {
    throw new CircuitOpenError('database', breaker._nextAttemptAt);
  }

  // Optional operation context (e.g. TrustFi multi-asset flow identifiers).
  // Kept together in every log/error so asset, fee, tenant and settlement
  // context is never split across records.
  const operationContext = context
    ? {
        assetId: context.assetId ?? null,
        feeId: context.feeId ?? null,
        tenantId: context.tenantId ?? null,
        settlementId: context.settlementId ?? null,
      }
    : null;

  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : null;

  let lastError;

  for (let attempt = 1; attempt <= config.attempts; attempt++) {
    try {
      const result = timeoutMs
        ? await breaker.execute(() => withTimeout(operation, timeoutMs, operationContext))
        : await breaker.execute(operation);
      return result;
    } catch (error) {
      // Re-throw immediately for circuit-open rejections — no retry
      if (error instanceof CircuitOpenError) {
        throw error;
      }

      lastError = error;

      // Track connection errors
      dbConnectionErrorsTotal.inc({
        error_type: error.code || 'unknown',
      });

      // If this is the last attempt or error is not retryable, throw
      if (attempt === config.attempts || !isRetryableError(error)) {
        if (operationContext) {
          log.error({
            message: 'db_retry_exhausted',
            attempt,
            maxAttempts: config.attempts,
            error: error.message,
            ...operationContext,
          });
        }
        throw error;
      }

      // Calculate delay with exponential backoff
      const delay = config.delay * Math.pow(config.backoff, attempt - 1);

      log.warn({
        message: 'db_retry_attempt',
        attempt,
        maxAttempts: config.attempts,
        error: error.message,
        retryInMs: delay,
        ...(operationContext || {}),
      });

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

/**
 * Enforce a bounded timeout on an in-flight operation.
 * Rejects with a retryable timeout error carrying the operation context so
 * callers can reconcile the in-flight state instead of silently losing data.
 *
 * @param {Function} operation - Async operation to bound
 * @param {number} timeoutMs - Maximum time to wait for the operation
 * @param {Object|null} context - Optional operation context identifiers
 * @returns {Promise} Operation result
 */
export function withTimeout(operation, timeoutMs, context = null) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const error = new Error(`Operation timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      error.retryable = true;
      if (context) {
        error.context = { ...context };
      }
      reject(error);
    }, timeoutMs);

    Promise.resolve()
      .then(() => operation())
      .then(
        (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      );
  });
}

/**
 * Enhanced Prisma middleware with retry logic for transient failures
 * @param {import('@prisma/client').PrismaClient} prisma
 */
export function attachRetryMiddleware(prisma) {
  if (typeof prisma.$use !== 'function') {
    log.debug({ message: 'db_retry_middleware_unavailable' });
    return;
  }

  prisma.$use(async (params, next) => {
    return retryDatabaseOperation(() => next(params));
  });
}
