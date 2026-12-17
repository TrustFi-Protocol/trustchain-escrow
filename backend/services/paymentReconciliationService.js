/**
 * Payment Reconciliation Service
 *
 * Reconciles `Payment` records against Stellar transaction monitor outcomes so
 * that failed or unconfirmed on-chain submissions do not remain marked as
 * successful. Every correction is written to the audit log.
 *
 * Monitor status → expected payment status:
 *   CONFIRMED        → Completed
 *   FAILED / TIMEOUT → Failed
 *   PENDING          → Processing (only corrects payments already marked Completed)
 */

import prisma from '../lib/prisma.js';
import { createModuleLogger } from '../config/logger.js';
import auditService, { AuditCategory, AuditAction } from './auditService.js';
import { TxStatus } from './stellarMonitorService.js';
import { isValidStellarTransactionHash } from '../../shared/stellarTransactionHash.js';

const log = createModuleLogger('paymentReconciliation');

export const RECONCILE_ACTOR = 'system:payment-reconciliation';

const RECONCILABLE_STATUSES = ['Pending', 'Processing', 'Completed'];

/**
 * Retry/timeout policy for in-flight reconciliation operations.
 *
 * - Each batch attempt is bounded by `timeoutMs` so a hung dependency cannot
 *   stall the reconciliation loop indefinitely.
 * - Transient dependency failures are retried up to `maxRetries` times with
 *   exponential backoff (`retryDelayMs * 2^attempt`).
 * - When retries are exhausted the failure is surfaced (thrown) with full
 *   asset/fee/tenant/settlement context so no reconciliation is silently lost.
 */
export const RECONCILIATION_RETRY_POLICY = Object.freeze({
  maxRetries: 2,
  retryDelayMs: 250,
  timeoutMs: 10_000,
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, context) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error('payment_reconciliation_timeout');
      err.code = 'RECONCILIATION_TIMEOUT';
      err.context = context;
      reject(err);
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function runWithRetry(operation, context, policy = RECONCILIATION_RETRY_POLICY) {
  let lastError;
  for (let attempt = 0; attempt <= policy.maxRetries; attempt += 1) {
    try {
      return await withTimeout(operation(), policy.timeoutMs, { ...context, attempt });
    } catch (err) {
      lastError = err;
      log.error({
        message: 'payment_reconciliation_attempt_failed',
        ...context,
        attempt,
        errorCode: err?.code ?? null,
        error: err?.message,
      });
      if (attempt < policy.maxRetries) {
        await sleep(policy.retryDelayMs * 2 ** attempt);
      }
    }
  }
  const error = new Error('payment_reconciliation_failed');
  error.code = 'RECONCILIATION_FAILED';
  error.context = context;
  error.cause = lastError;
  throw error;
}

/**
 * Builds the shared asset/fee/tenant/settlement context for a payment so that
 * logs and audit records always carry the identifiers together.
 */
export function buildReconciliationContext(payment, monitor) {
  return {
    paymentId: payment.id,
    txHash: payment.txHash,
    asset: payment.asset ?? payment.assetCode ?? null,
    assetIssuer: payment.assetIssuer ?? null,
    fee: payment.fee ?? payment.feeAmount ?? null,
    tenantId: payment.tenantId ?? null,
    settlementId: payment.settlementId ?? payment.escrowId ?? null,
    txStatus: monitor?.status ?? null,
    errorCode: monitor?.errorCode ?? null,
  };
}

/**
 * Returns the payment status implied by a monitor outcome, or null when the
 * current payment status is already consistent.
 */
export function expectedPaymentStatus(paymentStatus, txStatus) {
  let expected;
  if (txStatus === TxStatus.CONFIRMED) expected = 'Completed';
  else if (txStatus === TxStatus.FAILED || txStatus === TxStatus.TIMEOUT) expected = 'Failed';
  else if (txStatus === TxStatus.PENDING)
    expected = paymentStatus === 'Completed' ? 'Processing' : null;
  else expected = null;

  return expected && expected !== paymentStatus ? expected : null;
}

function auditActionFor(status) {
  if (status === 'Completed') return AuditAction.PAYMENT_COMPLETED;
  if (status === 'Failed') return AuditAction.PAYMENT_FAILED;
  return AuditAction.PAYMENT_INITIATED;
}

/**
 * Reconcile a batch of payments linked to monitored transactions.
 *
 * @param {object} [opts]
 * @param {number} [opts.batchSize=100]
 * @returns {Promise<{ checked: number, updated: number, changes: Array<object> }>}
 */
export async function reconcilePayments({
  batchSize = 100,
  retryPolicy = RECONCILIATION_RETRY_POLICY,
} = {}) {
  const fetchedPayments = await runWithRetry(
    () =>
      prisma.payment.findMany({
        where: { txHash: { not: null }, status: { in: RECONCILABLE_STATUSES } },
        take: batchSize,
        orderBy: { updatedAt: 'asc' },
      }),
    { operation: 'fetch_payments', batchSize },
    retryPolicy,
  );
  const payments = fetchedPayments.filter((payment) =>
    isValidStellarTransactionHash(payment.txHash),
  );
  if (payments.length === 0) return { checked: 0, updated: 0, changes: [] };

  const monitors = await runWithRetry(
    () =>
      prisma.transactionMonitor.findMany({
        where: { txHash: { in: payments.map((p) => p.txHash) } },
      }),
    { operation: 'fetch_monitors', batchSize: payments.length },
    retryPolicy,
  );
  const monitorByHash = new Map(monitors.map((m) => [m.txHash, m]));

  const changes = [];
  for (const payment of payments) {
    const monitor = monitorByHash.get(payment.txHash);
    if (!monitor) continue;

    const nextStatus = expectedPaymentStatus(payment.status, monitor.status);
    if (!nextStatus) continue;

    const context = buildReconciliationContext(payment, monitor);

    await runWithRetry(
      () => prisma.payment.update({ where: { id: payment.id }, data: { status: nextStatus } }),
      { operation: 'update_payment', ...context },
      retryPolicy,
    );

    const change = {
      ...context,
      previousStatus: payment.status,
      newStatus: nextStatus,
    };
    changes.push(change);

    await runWithRetry(
      () =>
        auditService.log({
          category: AuditCategory.PAYMENT,
          action: auditActionFor(nextStatus),
          actor: RECONCILE_ACTOR,
          resourceId: payment.id,
          metadata: { ...change, reconciled: true },
        }),
      { operation: 'audit_log', ...context },
      retryPolicy,
    );

    log.warn({ message: 'payment_reconciled', ...change });
  }

  return { checked: payments.length, updated: changes.length, changes };
}

export default {
  reconcilePayments,
  expectedPaymentStatus,
  buildReconciliationContext,
  RECONCILIATION_RETRY_POLICY,
};
