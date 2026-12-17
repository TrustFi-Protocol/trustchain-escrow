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
 * Error thrown when an operation exceeds its bounded timeout.
 * Carries `code = 'ETIMEDOUT'` so callers can distinguish timeouts from
 * other dependency failures and decide whether to reconcile.
 */
export class TimeoutError extends Error {
  constructor(message = 'Operation timed out', timeoutMs) {
    super(message);
    this.name = 'TimeoutError';
    this.code = 'ETIMEDOUT';
    if (timeoutMs !== undefined) {
      this.timeoutMs = timeoutMs;
    }
  }
}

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
 * Race an operation against a bounded timeout.
 *
 * @param {Function} operation - Async operation to execute
 * @param {number} timeoutMs - Maximum time to wait for the operation
 * @returns {Promise} Operation result
 * @throws {TimeoutError} When the operation exceeds `timeoutMs`
 */
function withTimeout(operation, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) {
    return Promise.resolve().then(operation);
  }

  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new TimeoutError(`Operation timed out after ${timeoutMs}ms`, timeoutMs));
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  });

  return Promise.race([Promise.resolve().then(operation), timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

/**
 * Retry an operation with exponential backoff and a bounded per-attempt timeout.
 *
 * Each attempt is raced against `timeoutMs`. A timeout rejects with a
 * `TimeoutError` (`code = 'ETIMEDOUT'`). By default timeouts are NOT retried so
 * callers can decide whether to reconcile an in-flight operation; pass
 * `retryOnTimeout: true` to opt in to retrying timed-out attempts.
 *
 * Non-retryable errors (per `isRetryableError`) stop retrying immediately.
 *
 * @param {Function} operation - Async operation to retry
 * @param {Object} [options] - Retry options
 * @param {number} [options.attempts=3] - Maximum number of attempts
 * @param {number} [options.delayMs=1000] - Base delay between attempts
 * @param {number} [options.backoff=2] - Exponential backoff multiplier
 * @param {number} [options.timeoutMs] - Per-attempt timeout in milliseconds
 * @param {boolean} [options.retryOnTimeout=false] - Whether to retry timed-out attempts
 * @param {Function} [options.onAttempt] - Called before each attempt: ({ attempt, maxAttempts })
 * @param {Function} [options.onTimeout] - Called when an attempt times out: (error, { attempt, maxAttempts })
 * @returns {Promise} Operation result
 */
export async function retryWithTimeout(operation, options = {}) {
  const {
    attempts = RETRY_ATTEMPTS,
    delayMs = RETRY_DELAY_MS,
    backoff = RETRY_BACKOFF_MULTIPLIER,
    timeoutMs,
    retryOnTimeout = false,
    onAttempt,
    onTimeout,
  } = options;

  const maxAttempts = Math.max(1, attempts);
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (typeof onAttempt === 'function') {
      try {
        onAttempt({ attempt, maxAttempts });
      } catch (hookError) {
        log.warn({
          message: 'retry_on_attempt_hook_failed',
          attempt,
          error: hookError?.message,
        });
      }
    }

    try {
      return await withTimeout(operation, timeoutMs);
    } catch (error) {
      lastError = error;

      const isTimeout = error instanceof TimeoutError || error?.code === 'ETIMEDOUT';

      if (isTimeout && typeof onTimeout === 'function') {
        try {
          onTimeout(error, { attempt, maxAttempts });
        } catch (hookError) {
          log.warn({
            message: 'retry_on_timeout_hook_failed',
            attempt,
            error: hookError?.message,
          });
        }
      }

      // Timeouts are not retried unless explicitly configured.
      if (isTimeout && !retryOnTimeout) {
        throw error;
      }

      // Stop retrying on non-retryable errors.
      if (!isTimeout && !isRetryableError(error)) {
        throw error;
      }

      if (attempt === maxAttempts) {
        throw error;
      }

      const delay = delayMs * Math.pow(backoff, attempt - 1);

      log.warn({
        message: 'operation_retry_attempt',
        attempt,
        maxAttempts,
        error: error?.message,
        errorCode: error?.code,
        retryInMs: delay,
      });

      await new Promise((resolve) => setTimeout(resolve, delay));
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