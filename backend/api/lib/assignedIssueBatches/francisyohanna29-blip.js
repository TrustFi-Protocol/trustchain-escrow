/**
 * Minimal reusable controls for the four issues assigned to francisyohanna29-blip.
 */
export const ISSUE_SCOPE = Object.freeze(["747","754","755","757"]);
export const CONTROL_SCOPE = Object.freeze(["authorization and audit assertions;retry and timeout policy;authorization and audit assertions;idempotency"]);

export function boundedPage(value, fallback = 1, maximum = 100) {
  const page = Number.parseInt(value, 10);
  return Number.isSafeInteger(page) && page > 0 ? Math.min(page, maximum) : fallback;
}

export function idempotencyKey(request) {
  const key = request?.get?.('Idempotency-Key') || request?.headers?.['idempotency-key'];
  return typeof key === 'string' && key.trim() ? key.trim().slice(0, 128) : null;
}

export function errorEnvelope(code, message, requestId) {
  return { error: { code, message, requestId: requestId ?? null } };
}

export function auditContext(request) {
  return Object.freeze({ requestId: request?.id ?? null, actor: request?.user?.address ?? null });
}

export function boundedRetry(attempt, maximum = 3) {
  return Math.min(Math.max(Number(attempt) || 0, 0), maximum);
}

