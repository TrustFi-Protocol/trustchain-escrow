/**
 * Database Retry and Reconnection Utilities
 *
 * Provides retry logic for transient database errors and enhanced error handling.
 * Integrates with the circuit breaker to stop retrying when a dependency is
 * confirmed unhealthy, preventing cascading failures.
 */

import { createModuleLogger } from '../config/logger.js';
import { dbConnectionErrorsTotal, dependencyRetryAttemptsTotal, dependencyRetryExhaustedTotal } from './metrics.js';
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
export async function retryDatabaseOperation(operation, config = retryConfig) {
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

  let lastError;

  for (let attempt = 1; attempt <= config.attempts; attempt++) {
    try {
      const result = await breaker.execute(operation);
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
      });

      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

/**
 * Classify whether a dependency error is a retryable timeout/transient failure.
 * Validation and other client errors are never retryable.
 * @param {Error} error
 * @returns {boolean}
 */
export function isRetryableDependencyTimeout(error) {
  if (!error) return false;
  if (error.name === 'ValidationError' || error.code === 'VALIDATION_ERROR') return false;
  if (error.code === 'ETIMEDOUT' || error.code === 'P1008' || error.code === 'P2028') return true;
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : '';
  return message.includes('timeout') || message.includes('timed out');
}

/**
 * Run an operation with a bounded timeout budget and retry on retryable timeouts.
 *
 * Each attempt is raced against the timeout budget. Retryable dependency timeouts
 * are retried up to `maxAttempts`; non-retryable errors (e.g. validation errors)
 * are rethrown immediately. Emits retry-attempt and retry-exhaustion metrics and
 * attaches the supplied structured context to retry warning logs.
 *
 * @param {Function} operation - Async operation to execute
 * @param {Object} options
 * @param {number} [options.timeoutMs=5000] - Per-attempt timeout budget in ms
 * @param {number} [options.maxAttempts=3] - Maximum number of attempts
 * @param {Function} [options.isRetryable] - Predicate classifying retryable errors
 * @param {Object} [options.context] - Structured context (asset, fee, tenant, settlement ids)
 * @returns {Promise} Operation result
 */
export async function retryWithTimeout(operation, options = {}) {
  const {
    timeoutMs = 5000,
    maxAttempts = 3,
    isRetryable = isRetryableDependencyTimeout,
    context = {},
  } = options;

  const attempts = Math.max(1, Number(maxAttempts) || 1);
  const budget = Math.max(1, Number(timeoutMs) || 1);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => operation(attempt)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const timeoutError = new Error(`Dependency operation timed out after ${budget}ms`);
            timeoutError.code = 'ETIMEDOUT';
            timeoutError.name = 'TimeoutError';
            reject(timeoutError);
          }, budget);
        }),
      ]);
      return result;
    } catch (error) {
      lastError = error;
      const retryable = typeof isRetryable === 'function' ? isRetryable(error) : false;

      if (!retryable || attempt === attempts) {
        if (retryable) {
          dependencyRetryExhaustedTotal.inc({
            error_type: error?.code || 'timeout',
            ...(context.assetId ? { asset_id: String(context.assetId) } : {}),
            ...(context.tenantId ? { tenant_id: String(context.tenantId) } : {}),
          });
        }
        throw error;
      }

      dependencyRetryAttemptsTotal.inc({
        error_type: error?.code || 'timeout',
        ...(context.assetId ? { asset_id: String(context.assetId) } : {}),
        ...(context.tenantId ? { tenant_id: String(context.tenantId) } : {}),
      });

      log.warn({
        message: 'dependency_retry_attempt',
        attempt,
        maxAttempts: attempts,
        timeoutMs: budget,
        error: error?.message,
        errorCode: error?.code,
        ...context,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  throw lastError;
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
