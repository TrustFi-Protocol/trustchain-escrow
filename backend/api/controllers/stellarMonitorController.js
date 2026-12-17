/**
 * Stellar Monitor Controller
 *
 * API endpoints for the Stellar transaction monitoring service.
 * All endpoints require authentication and live under /api/v1/stellar-monitor.
 */

import { logControllerError } from '../../config/logger.js';
import { isValidStellarTransactionHash } from '../../../shared/stellarTransactionHash.js';
import {
  recordTransaction,
  getMonitorStatus,
  getRecentTransactions,
  getReviewNeededTransactions,
} from '../../services/stellarMonitorService.js';

/**
 * TrustFi asset routing invariant helpers.
 *
 * Every monitored transaction must carry the full asset/fee/tenant/settlement
 * context so that in-flight operations can be retried or reconciled without
 * silent data loss.
 */
const ASSET_CODE_PATTERN = /^[A-Za-z0-9]{1,12}$/;
const STELLAR_ACCOUNT_PATTERN = /^G[A-Z2-7]{55}$/;
const SETTLEMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

const DEFAULT_DEPENDENCY_TIMEOUT_MS = 10_000;
const DEFAULT_DEPENDENCY_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 100;

/**
 * In-memory reconciliation markers for in-flight operations that failed
 * terminally. Keyed by correlation id so operators/tests can inspect or
 * replay them without losing the original asset/fee/tenant/settlement context.
 */
const reconciliationMarkers = new Map();
const MAX_RECONCILIATION_MARKERS = 500;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const normalizeAmount = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return amount;
};

const normalizeFee = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const fee = Number(value);
  if (!Number.isFinite(fee) || fee < 0) return null;
  return fee;
};

/**
 * Validate the TrustFi asset routing invariant for a transaction payload.
 *
 * @param {object} payload
 * @returns {{ valid: boolean, message?: string, context: object }}
 */
export const validateAssetRoutingInvariant = (payload = {}) => {
  const {
    assetCode,
    assetIssuer,
    amount,
    fee,
    tenantId,
    settlementId,
    escrowId,
  } = payload;

  const normalizedAmount = normalizeAmount(amount);
  const normalizedFee = normalizeFee(fee);
  const normalizedSettlementId = isNonEmptyString(settlementId)
    ? settlementId
    : isNonEmptyString(escrowId)
      ? escrowId
      : null;

  const context = {
    assetCode: isNonEmptyString(assetCode) ? assetCode : null,
    assetIssuer: isNonEmptyString(assetIssuer) ? assetIssuer : null,
    amount: normalizedAmount,
    fee: normalizedFee,
    tenantId: isNonEmptyString(tenantId) ? tenantId : null,
    settlementId: normalizedSettlementId,
  };

  if (!isNonEmptyString(assetCode) || !ASSET_CODE_PATTERN.test(assetCode)) {
    return {
      valid: false,
      message: 'assetCode is required and must be 1-12 alphanumeric characters',
      context,
    };
  }
  if (!isNonEmptyString(assetIssuer) || !STELLAR_ACCOUNT_PATTERN.test(assetIssuer)) {
    return {
      valid: false,
      message: 'assetIssuer is required and must be a valid Stellar account address',
      context,
    };
  }
  if (normalizedAmount === null) {
    return {
      valid: false,
      message: 'amount is required and must be a positive number',
      context,
    };
  }
  if (normalizedFee === null) {
    return {
      valid: false,
      message: 'fee is required and must be a non-negative number',
      context,
    };
  }
  if (!isNonEmptyString(tenantId)) {
    return {
      valid: false,
      message: 'tenantId is required',
      context,
    };
  }
  if (!normalizedSettlementId || !SETTLEMENT_ID_PATTERN.test(normalizedSettlementId)) {
    return {
      valid: false,
      message: 'settlementId (or escrowId) is required and must be a valid identifier',
      context,
    };
  }

  return { valid: true, context };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const withTimeout = (promise, timeoutMs) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error(`Dependency call timed out after ${timeoutMs}ms`);
      timeoutError.code = 'DEPENDENCY_TIMEOUT';
      reject(timeoutError);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Bounded retry/timeout wrapper for dependency (service) calls.
 * Retries transient failures with exponential backoff and enforces a per-attempt timeout.
 */
export const runWithRetry = async (
  operation,
  {
    retries = DEFAULT_DEPENDENCY_RETRIES,
    timeoutMs = DEFAULT_DEPENDENCY_TIMEOUT_MS,
    baseDelayMs = DEFAULT_RETRY_BASE_DELAY_MS,
  } = {},
) => {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await withTimeout(Promise.resolve().then(operation), timeoutMs);
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(baseDelayMs * 2 ** attempt);
      }
    }
  }
  throw lastError;
};

const recordReconciliationMarker = (correlationId, context, error) => {
  if (reconciliationMarkers.size >= MAX_RECONCILIATION_MARKERS) {
    const oldestKey = reconciliationMarkers.keys().next().value;
    if (oldestKey !== undefined) reconciliationMarkers.delete(oldestKey);
  }
  reconciliationMarkers.set(correlationId, {
    correlationId,
    ...context,
    status: 'RECONCILIATION_REQUIRED',
    errorCode: error?.code || 'DEPENDENCY_FAILURE',
    errorMessage: error?.message,
    recordedAt: new Date().toISOString(),
  });
};

/**
 * Snapshot the reconciliation markers recorded for terminally failed operations.
 */
export const getReconciliationMarkers = () =>
  Array.from(reconciliationMarkers.values()).map((marker) => ({ ...marker }));

/**
 * Clear reconciliation markers (used by tests).
 */
export const clearReconciliationMarkers = () => reconciliationMarkers.clear();
=======

/**
 * In-memory SLA metrics for webhook delivery latency.
 *
 * Tracks the time from source event ingestion to webhook delivery success,
 * broken down into queue wait and delivery duration. Kept intentionally
 * lightweight so it can be observed by tests and scraped by monitoring.
 */
const webhookSlaMetrics = {
  observations: 0,
  queueWaitMs: { count: 0, total: 0, max: 0 },
  deliveryMs: { count: 0, total: 0, max: 0 },
  totalMs: { count: 0, total: 0, max: 0 },
};

const toFiniteMs = (value) => {
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};

/**
 * Record a single webhook delivery SLA observation.
 *
 * @param {object} observation
 * @param {number} observation.ingestedAt - epoch ms when the source event was ingested
 * @param {number} observation.queuedAt - epoch ms when the webhook was enqueued
 * @param {number} observation.deliveredAt - epoch ms when delivery succeeded
 * @returns {object|null} the recorded sample, or null when timestamps are invalid
 */
export const observeWebhookDelivery = ({ ingestedAt, queuedAt, deliveredAt } = {}) => {
  const ingested = toFiniteMs(ingestedAt);
  const queued = toFiniteMs(queuedAt);
  const delivered = toFiniteMs(deliveredAt);

  if (ingested === null || queued === null || delivered === null) {
    return null;
  }

  const queueWaitMs = Math.max(0, queued - ingested);
  const deliveryMs = Math.max(0, delivered - queued);
  const totalMs = Math.max(0, delivered - ingested);

  webhookSlaMetrics.observations += 1;
  for (const [bucket, value] of [
    [webhookSlaMetrics.queueWaitMs, queueWaitMs],
    [webhookSlaMetrics.deliveryMs, deliveryMs],
    [webhookSlaMetrics.totalMs, totalMs],
  ]) {
    bucket.count += 1;
    bucket.total += value;
    bucket.max = Math.max(bucket.max, value);
  }

  return { queueWaitMs, deliveryMs, totalMs };
};

/**
 * Snapshot the current webhook delivery SLA metrics.
 * Averages are returned in milliseconds (0 when no observations exist).
 */
export const getWebhookSlaMetrics = () => {
  const summarize = (bucket) => ({
    count: bucket.count,
    totalMs: bucket.total,
    maxMs: bucket.max,
    avgMs: bucket.count > 0 ? bucket.total / bucket.count : 0,
  });

  return {
    observations: webhookSlaMetrics.observations,
    queueWait: summarize(webhookSlaMetrics.queueWaitMs),
    delivery: summarize(webhookSlaMetrics.deliveryMs),
    total: summarize(webhookSlaMetrics.totalMs),
  };
};

/**
 * GET /api/v1/stellar-monitor/status
 * Returns the current monitoring service status and transaction counts.
 */
const getStatus = async (req, res) => {
  try {
    const status = await getMonitorStatus();
    res.json({ data: status });
  } catch (err) {
    logControllerError('stellarMonitor.getStatus', err, req);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  }
};

/**
 * GET /api/v1/stellar-monitor/sla
 * Returns webhook delivery latency SLA metrics (queue wait + delivery duration).
 */
const getSlaMetrics = async (req, res) => {
  try {
    res.json({ data: getWebhookSlaMetrics() });
  } catch (err) {
    logControllerError('stellarMonitor.getSlaMetrics', err, req);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  }
};

/**
 * POST /api/v1/stellar-monitor/transactions
 * Register a new transaction for monitoring.
 */
const trackTransaction = async (req, res) => {
  try {
    const {
      txHash,
      fromAddress,
      toAddress,
      amount,
      memo,
      escrowId,
      assetCode,
      assetIssuer,
      fee,
      tenantId,
      settlementId,
    } = req.body;

    if (!isValidStellarTransactionHash(txHash)) {
      return res.status(400).json({
        error: {
          code: 'VALIDATION_ERROR',
          message: txHash
            ? 'txHash must be a 64-character hexadecimal Stellar hash'
            : 'txHash is required',
        },
      });
    }
    if (!fromAddress || typeof fromAddress !== 'string') {
      return res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: 'fromAddress is required' },
      });
    }

    const routing = validateAssetRoutingInvariant({
      assetCode,
      assetIssuer,
      amount,
      fee,
      tenantId,
      settlementId,
      escrowId,
    });
    if (!routing.valid) {
      return res.status(400).json({
        error: { code: 'VALIDATION_ERROR', message: routing.message },
      });
    }

    const correlationId = req.correlationId || `stellar-monitor-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const context = { ...routing.context, txHash, correlationId };

    let record;
    try {
      record = await runWithRetry(() =>
        recordTransaction({
          txHash,
          fromAddress,
          toAddress,
          amount: routing.context.amount,
          memo,
          escrowId: routing.context.settlementId,
          assetCode: routing.context.assetCode,
          assetIssuer: routing.context.assetIssuer,
          fee: routing.context.fee,
          tenantId: routing.context.tenantId,
          settlementId: routing.context.settlementId,
          correlationId,
        }),
      );
    } catch (dependencyErr) {
      recordReconciliationMarker(correlationId, context, dependencyErr);
      const enriched = new Error(
        `Failed to record transaction for asset ${context.assetCode}/${context.assetIssuer} ` +
          `(fee=${context.fee}, amount=${context.amount}, tenant=${context.tenantId}, ` +
          `settlement=${context.settlementId}, correlationId=${correlationId}): ${dependencyErr.message}`,
      );
      enriched.code = dependencyErr.code || 'DEPENDENCY_FAILURE';
      enriched.correlationId = correlationId;
      enriched.context = context;
      enriched.cause = dependencyErr;
      throw enriched;
    }

    res.status(201).json({ data: record });
  } catch (err) {
    logControllerError('stellarMonitor.trackTransaction', err, req);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  }
};

/**
 * GET /api/v1/stellar-monitor/transactions
 * List recent monitored transactions with optional status filter.
 */
const listTransactions = async (req, res) => {
  try {
    const { status, page, limit } = req.query;
    const result = await getRecentTransactions({ status, page, limit });
    res.json(result);
  } catch (err) {
    logControllerError('stellarMonitor.listTransactions', err, req);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  }
};

/**
 * GET /api/v1/stellar-monitor/review
 * Admin-only: list transactions requiring manual review (stuck pending or ambiguous failure).
 */
const listReviewNeeded = async (req, res) => {
  try {
    const { page, limit } = req.query;
    const result = await getReviewNeededTransactions({ page, limit });
    res.json(result);
  } catch (err) {
    logControllerError('stellarMonitor.listReviewNeeded', err, req);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: err.message } });
  }
};

export default {
  getStatus,
  getSlaMetrics,
  trackTransaction,
  listTransactions,
  listReviewNeeded,
  validateAssetRoutingInvariant,
  runWithRetry,
  getReconciliationMarkers,
  clearReconciliationMarkers,
};
