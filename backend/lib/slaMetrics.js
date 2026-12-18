import client from 'prom-client';
import {
  register, dependencyTimeoutsTotal, dependencyTimeoutDuration,
  dependencyTimeoutReconciliationsTotal,
} from './metrics.js';

const deliveryLatency = new client.Histogram({
  name: 'event_delivery_attempt_latency_ms',
  help: 'Time from ledger close to the reported webhook delivery attempt',
  labelNames: ['status'],
  buckets: [100, 500, 1000, 5000, 30000, 60000],
  registers: [register],
});

export function observeWebhookDelivery({ ingestedAt, deliveredAt, status }) {
  const latencyMs = Math.max(0, deliveredAt - ingestedAt);
  deliveryLatency.observe({ status }, latencyMs);
  return { latencyMs };
}

function identifier(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 128) : null;
}

export function operationContext(req) {
  return {
    asset: identifier(req.body?.asset ?? req.headers['x-trustfi-asset']),
    fee: identifier(req.body?.feeId ?? req.body?.fee ?? req.headers['x-trustfi-fee']),
    tenant: identifier(req.tenant?.id),
    settlement: identifier(req.body?.settlementId ?? req.headers['x-trustfi-settlement']),
  };
}

export function isTimeout(err) {
  return ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'P1008', 'P2024', 'REQUEST_TIMEOUT'].includes(err?.code)
    || /\b(?:timed? out|timeout)\b/i.test(err?.message ?? '');
}

// Raw IDs belong in correlated logs, never in unbounded time series.
export function recordTimeout(req, dependency, operation, startedAt) {
  const context = operationContext(req);
  const labels = { dependency, operation };
  for (const [key, value] of Object.entries(context)) labels[key] = value ? 'present' : 'unknown';
  const durationMs = Date.now() - startedAt;
  dependencyTimeoutsTotal.inc(labels);
  dependencyTimeoutDuration.observe(labels, durationMs);
  const details = { ...context, dependency, operation, requestId: req.id, durationMs };
  req.log?.warn(details, 'Dependency timed out');
  return (outcome) => {
    dependencyTimeoutReconciliationsTotal.inc({ ...labels, outcome });
    req.log?.info({ ...details, outcome }, 'Late dependency outcome');
  };
}
