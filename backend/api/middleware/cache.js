/**
 * HTTP Response Cache Middleware
 *
 * Drop-in Express middleware that caches GET responses and handles
 * cache invalidation for mutating requests.
 *
 * ## Usage
 *
 * ### Cache a route
 *
 *   import { cacheResponse } from '../middleware/cache.js';
 *
 *   router.get('/', cacheResponse({ ttl: 30, tags: ['escrows'] }), controller.list);
 *   router.get('/:id', cacheResponse({ ttl: 60, tags: req => [`escrow:${req.params.id}`] }), controller.get);
 *
 * ### Invalidate on mutation
 *
 *   import { invalidateOn } from '../middleware/cache.js';
 *
 *   router.post('/', invalidateOn({ tags: ['escrows'] }), controller.create);
 *   router.patch('/:id', invalidateOn({ tags: req => [`escrow:${req.params.id}`, 'escrows'] }), controller.update);
 *
 * ## Cache key
 *
 * Default: `t:<tenant-slug>:http:<method>:<path>:<sha256-query-16chars>`
 * Public (tenantless) routes fall back to `t:_global:...`.
 * Override with the `keyFn` option — custom keyFn MUST include tenant context
 * to avoid cross-tenant collisions.
 *
 * ## TTL configuration
 *
 * Per-route TTL via the `ttl` option (seconds).
 * Global defaults via environment variables:
 *
 *   CACHE_TTL_DEFAULT=60
 *   CACHE_TTL_LIST=15
 *   CACHE_TTL_DETAIL=30
 *   CACHE_TTL_LEADERBOARD=300
 *   CACHE_TTL_EVENTS=15
 *   CACHE_TTL_REPUTATION=60
 *   CACHE_TTL_STATIC=600
 *
 * Each must be a whole number of seconds in [1, MAX_TTL_SECONDS]; invalid
 * values (and invalid middleware options) throw at startup.
 *
 * ## Retry, timeout and reconciliation contract
 *
 * Every cache backend call (`get`, `setWithTags`, `invalidateTags`,
 * `invalidate`, `invalidatePrefix`) is wrapped in an explicit timeout
 * (`CACHE_OP_TIMEOUT_MS`, default 250ms) and a bounded retry
 * (`CACHE_OP_MAX_ATTEMPTS`, default 2 attempts) for transient failures.
 *
 * - **Timeout / retry exhaustion on read**: the middleware reconciles by
 *   serving the last known good entry for the key when one is retained in
 *   memory (`X-Cache: STALE`), otherwise it bypasses the cache
 *   (`X-Cache: BYPASS`) and passes through to the handler. A failed read never
 *   falls back to another tenant's entry.
 * - **Timeout / retry exhaustion on write**: the response is still sent to the
 *   client, but the partial entry is NOT written and the failure is propagated
 *   to the caller via the `onCacheError` hook (and logged). No silent partial
 *   writes.
 * - **Timeout / retry exhaustion on invalidation**: the failure is propagated
 *   to the caller via `onCacheError` (and logged) so the mutation can be
 *   reconciled; the request itself is not blocked.
 *
 * Every log entry and propagated error carries a correlated context object
 * with the TrustFi identifiers `asset`, `fee`, `tenant` and `settlement`
 * (resolved from the request) so retries and reconciliation can be traced.
 *
 * @module middleware/cache
 */

import { createHash } from 'crypto';
import cache from '../../lib/cache.js';
import { createSingleFlight, gracefullyDegrade } from '../../lib/operationalControls.js';
import { createModuleLogger } from '../../config/logger.js';

const log = createModuleLogger('middleware.cache');

/** Returned in place of a cache read when the cache backend is unavailable. */
const BYPASS = Symbol('cache.bypass');

/** Default per-operation timeout for cache backend calls (ms). */
export const CACHE_OP_TIMEOUT_MS = 250;

/** Default maximum attempts (initial try + retries) for cache backend calls. */
export const CACHE_OP_MAX_ATTEMPTS = 2;

/** Bounded in-memory retention of last known good entries for reconciliation. */
const LAST_GOOD_MAX = 500;
const lastGood = new Map();

function rememberLastGood(key, body) {
  if (lastGood.has(key)) lastGood.delete(key);
  lastGood.set(key, body);
  if (lastGood.size > LAST_GOOD_MAX) {
    const oldest = lastGood.keys().next().value;
    lastGood.delete(oldest);
  }
}

function forgetLastGood(key) {
  lastGood.delete(key);
}

/**
 * Builds the correlated TrustFi context attached to cache logs and errors.
 * Asset, fee, tenant and settlement identifiers are kept together.
 */
export function buildCacheContext(req) {
  return {
    asset: req?.asset?.id ?? req?.assetId ?? req?.params?.assetId ?? null,
    fee: req?.fee?.id ?? req?.feeId ?? req?.params?.feeId ?? null,
    tenant: req?.tenant?.id ?? req?.tenantId ?? null,
    settlement: req?.settlement?.id ?? req?.settlementId ?? req?.params?.settlementId ?? null,
  };
}

function cacheOpError(operation, context, cause) {
  const err = new Error(`Cache backend ${operation} failed after retries`);
  err.code = 'CACHE_BACKEND_UNAVAILABLE';
  err.operation = operation;
  err.context = context;
  if (cause) err.cause = cause;
  return err;
}

/**
 * Runs a cache backend operation with an explicit timeout and bounded retry.
 * Resolves with `{ ok: true, value }` or `{ ok: false, error }`; never throws.
 */
async function runCacheOp(operation, fn, context, options = {}) {
  const timeoutMs = options.timeoutMs ?? CACHE_OP_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? CACHE_OP_MAX_ATTEMPTS;
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const value = await withTimeout(Promise.resolve().then(fn), timeoutMs, operation);
      return { ok: true, value };
    } catch (error) {
      lastError = error;
      log.warn({
        message: 'cache_backend_attempt_failed',
        operation,
        attempt,
        maxAttempts,
        timeout: error?.code === 'CACHE_OP_TIMEOUT',
        context,
      });
    }
  }
  const error = cacheOpError(operation, context, lastError);
  log.error({
    message: 'cache_backend_unavailable',
    operation,
    attempts: maxAttempts,
    context,
  });
  return { ok: false, error };
}

function withTimeout(promise, timeoutMs, operation) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Cache backend ${operation} timed out`);
      err.code = 'CACHE_OP_TIMEOUT';
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Logs a cache backend failure without keys, values or error text (driver
 * errors can echo keys), so log lines stay deterministic. Carries the
 * correlated TrustFi context.
 */
function degraded(operation, fallback, context = {}) {
  return () => {
    log.warn({ message: 'cache_backend_unavailable', operation, context });
    return fallback;
  };
}

// ── Configuration validation ──────────────────────────────────────────────────

/** Upper bound for any cache TTL (seconds). */
export const MAX_TTL_SECONDS = 86400;

const TTL_SETTINGS = {
  DEFAULT: ['CACHE_TTL_DEFAULT', 60],
  LIST: ['CACHE_TTL_LIST', 15],
  DETAIL: ['CACHE_TTL_DETAIL', 30],
  LEADERBOARD: ['CACHE_TTL_LEADERBOARD', 300],
  EVENTS: ['CACHE_TTL_EVENTS', 15],
  REPUTATION: ['CACHE_TTL_REPUTATION', 60],
  STATIC: ['CACHE_TTL_STATIC', 600],
};

/** Messages name the offending setting but never echo its value. */
function configError(message) {
  const err = new Error(`Invalid cache configuration: ${message}`);
  err.code = 'CACHE_CONFIG_INVALID';
  return err;
}

function isValidTtl(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_TTL_SECONDS;
}

/**
 * Parses and validates the CACHE_TTL_* settings, failing fast on bad input.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {Record<keyof typeof TTL_SETTINGS, number>}
 */
export function validateCacheConfig(env = process.env) {
  const ttl = {};
  for (const [name, [setting, fallback]] of Object.entries(TTL_SETTINGS)) {
    const raw = env[setting]?.trim();
    if (!raw) {
      ttl[name] = fallback;
      continue;
    }
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!isValidTtl(value)) {
      throw configError(
        `${setting} must be a whole number of seconds between 1 and ${MAX_TTL_SECONDS}`,
      );
    }
    ttl[name] = value;
  }
  return Object.freeze(ttl);
}

function assertListOption(fn, name, value) {
  if (!Array.isArray(value) && typeof value !== 'function') {
    throw configError(`${fn} option "${name}" must be an array or a function`);
  }
}

// ── TTL presets (overridable via env) ─────────────────────────────────────────

export const TTL = validateCacheConfig();

// ── Key builder ───────────────────────────────────────────────────────────────

/**
 * Builds a deterministic cache key from the request, scoped by tenant slug.
 *
 * Keys are prefixed with `t:<slug>:` so two tenants requesting the same path
 * never collide. The `_global` sentinel is used for requests that have no
 * tenant (health checks, public metrics).
 *
 * Query params are sorted and SHA-256 hashed (first 16 hex chars) to keep
 * long query strings from bloating Redis key storage.
 *
 * @param {import('express').Request} req
 * @returns {string}
 */
export function buildCacheKey(req) {

  const tenantSlug = req.tenant?.slug ?? '_global';
  const sortedQuery = Object.keys(req.query)
    .sort()
    .map((k) => `${k}=${req.query[k]}`)
    .join('&');
  const queryPart = sortedQuery
    ? ':' + createHash('sha256').update(sortedQuery).digest('hex').slice(0, 16)
    : '';
  return `t:${tenantSlug}:http:${req.method}:${req.path}${queryPart}`;
}

/**
 * Prefixes a tag with the request's tenant id so Tenant A's tag invalidation
 * never touches Tenant B's cached entries.
 * Falls back to the bare tag for tenantless (public) routes.
 *
 * @param {string} tag
 * @param {import('express').Request} req
 * @returns {string}
 */
function tenantTag(tag, req) {
  const tenantId = req.tenant?.id;
  return tenantId ? `t:${tenantId}:${tag}` : tag;
}

// ── Cache response middleware ─────────────────────────────────────────────────

/** Coalesces concurrent misses per tenant-scoped cache key. */
const inflightMisses = createSingleFlight();

/**
 * @typedef {Object} CacheOptions
 * @property {number}                          [ttl]    — TTL in seconds (default: TTL.DEFAULT)
 * @property {string[]|(req)=>string[]}        [tags]   — invalidation tags
 * @property {(req)=>string}                   [keyFn]  — custom key builder
 * @property {(req,res)=>boolean}              [skip]   — return true to bypass cache
 * @property {(err, req)=>void}                [onCacheError] — reconciliation hook for backend failures
 * @property {number}                          [timeoutMs] — per-operation backend timeout (ms)
 * @property {number}                          [maxAttempts] — bounded retry attempts
 */

/**
 * Middleware that serves cached responses for GET requests and stores
 * fresh responses in the cache after the controller runs.
 *
 * @param {CacheOptions} [options]
 * @returns {import('express').RequestHandler}
 */
export function cacheResponse(options = {}) {
  const {
    ttl = TTL.DEFAULT,
    tags = [],
    keyFn = buildCacheKey,
    skip,
    onCacheError,
    timeoutMs = CACHE_OP_TIMEOUT_MS,
    maxAttempts = CACHE_OP_MAX_ATTEMPTS,
  } = options;
  if (!isValidTtl(ttl)) {
    throw configError(
      `cacheResponse option "ttl" must be a whole number of seconds between 1 and ${MAX_TTL_SECONDS}`,
    );
  }
  assertListOption('cacheResponse', 'tags', tags);
  if (typeof keyFn !== 'function') throw configError('cacheResponse option "keyFn" must be a function');
  if (skip !== undefined && typeof skip !== 'function') {
    throw configError('cacheResponse option "skip" must be a function');
  }
  if (onCacheError !== undefined && typeof onCacheError !== 'function') {
    throw configError('cacheResponse option "onCacheError" must be a function');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw configError('cacheResponse option "timeoutMs" must be a positive integer');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw configError('cacheResponse option "maxAttempts" must be a positive integer');
  }

  return async (req, res, next) => {
    // Only cache GET / HEAD requests
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();

    // Allow per-request bypass (e.g. authenticated writes, admin routes)
    if (skip && skip(req, res)) return next();

    const key = keyFn(req);
    const context = buildCacheContext(req);

    // ── Cache hit ─────────────────────────────────────────────────────────────
    const read = await runCacheOp('get', () => cache.get(key), context, { timeoutMs, maxAttempts });

    // ── Backend unavailable: reconcile by serving the last known good entry ───
    // when one is retained, otherwise pass straight through to the handler.
    // Nothing is served from or written to the cache, so a failed read can
    // never fall back to another tenant's entry.
    if (!read.ok) {
      if (onCacheError) onCacheError(read.error, req);
      if (lastGood.has(key)) {
        res.setHeader('X-Cache', 'STALE');
        res.setHeader('X-Cache-Key', key);
        return res.json(lastGood.get(key));
      }
      res.setHeader('X-Cache', 'BYPASS');
      return next();
    }
    const cached = read.value;
    if (cached !== null) {
      rememberLastGood(key, cached);
      return sendHit(res, key, cached);
    }

    // ── Concurrent miss for the same tenant-scoped key ────────────────────────
    // Another request is already producing this entry: reuse its result rather
    // than running the handler and cache write a second time.
    if (inflightMisses.has(key)) {
      const shared = await inflightMisses(key, () => undefined);
      if (shared !== undefined) return sendHit(res, key, shared);
      res.setHeader('X-Cache', 'MISS');
      res.setHeader('X-Cache-Key', key);
      return next();
    }

    res.setHeader('X-Cache', 'MISS');
    res.setHeader('X-Cache-Key', key);

    // Leader: followers receive the cached body, or undefined when the handler
    // did not produce a cacheable response (they then run the handler themselves).
    let settle;
    const outcome = new Promise((resolve) => {
      settle = resolve;
    });
    inflightMisses(key, () => outcome);
    res.on('finish', () => settle(undefined));
    res.on('close', () => settle(undefined));

    // ── Intercept res.json to store the response (at most once) ───────────────
    const originalJson = res.json.bind(res);
    let handled = false;
    res.json = async (body) => {
      if (!handled) {
        handled = true;
        const ok = res.statusCode >= 200 && res.statusCode < 300;
        if (ok) {
          const resolvedTags = (typeof tags === 'function' ? tags(req) : tags).map((t) =>
            tenantTag(t, req),
          );
          const write = await runCacheOp(
            'set',
            () => cache.setWithTags(key, body, ttl, resolvedTags),
            context,
            { timeoutMs, maxAttempts },
          );
          if (write.ok) {
            rememberLastGood(key, body);
          } else {
            // Do not retain or write partial data; propagate the failure.
            if (onCacheError) onCacheError(write.error, req);
          }
        }
        settle(ok ? body : undefined);
      }
      return originalJson(body);
    };

    next();
  };
}

function sendHit(res, key, body) {
  res.setHeader('X-Cache', 'HIT');
  res.setHeader('X-Cache-Key', key);
  return res.json(body);
}

// ── Invalidation middleware ───────────────────────────────────────────────────

/**
 * @typedef {Object} InvalidateOptions
 * @property {string[]|(req)=>string[]}  [tags]     — tags to invalidate
 * @property {string[]|(req)=>string[]}  [keys]     — exact keys to invalidate
 * @property {string[]|(req)=>string[]}  [prefixes] — prefix patterns to invalidate
 * @property {'before'|'after'}          [when]     — 'before' (default) or 'after' the handler
 * @property {(err, req)=>void}          [onCacheError] — reconciliation hook for backend failures
 * @property {number}                    [timeoutMs] — per-operation backend timeout (ms)
 * @property {number}                    [maxAttempts] — bounded retry attempts
 */

/**
 * Middleware that invalidates cache entries before or after a mutating request.
 *
 * @param {InvalidateOptions} [options]
 * @returns {import('express').RequestHandler}
 */
export function invalidateOn(options = {}) {
  const {
    tags = [],
    keys = [],
    prefixes = [],
    when = 'after',
    onCacheError,
    timeoutMs = CACHE_OP_TIMEOUT_MS,
    maxAttempts = CACHE_OP_MAX_ATTEMPTS,
  } = options;
  if (when !== 'before' && when !== 'after') {
    throw configError('invalidateOn option "when" must be "before" or "after"');
  }
  assertListOption('invalidateOn', 'tags', tags);
  assertListOption('invalidateOn', 'keys', keys);
  assertListOption('invalidateOn', 'prefixes', prefixes);
  if (onCacheError !== undefined && typeof onCacheError !== 'function') {
    throw configError('invalidateOn option "onCacheError" must be a function');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw configError('invalidateOn option "timeoutMs" must be a positive integer');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw configError('invalidateOn option "maxAttempts" must be a positive integer');
  }

  const doInvalidate = async (req, context) => {
    // Deduplicate so a repeated tag/key/prefix is only invalidated once per request.
    const resolvedTags = unique((typeof tags === 'function' ? tags(req) : tags).map((t) =>
      tenantTag(t, req),
    ));
    const resolvedKeys = unique(typeof keys === 'function' ? keys(req) : keys);
    const resolvedPrefixes = unique(typeof prefixes === 'function' ? prefixes(req) : prefixes);

    const ops = [];
    if (resolvedTags.length) {
      ops.push(runCacheOp('invalidateTags', () => cache.invalidateTags(resolvedTags), context, { timeoutMs, maxAttempts }));
    }
    for (const k of resolvedKeys) {
      ops.push(runCacheOp('invalidate', () => cache.invalidate(k), context, { timeoutMs, maxAttempts }));
    }
    for (const p of resolvedPrefixes) {
      ops.push(runCacheOp('invalidatePrefix', () => cache.invalidatePrefix(p), context, { timeoutMs, maxAttempts }));
    }

    const results = await Promise.all(ops);
    const failed = results.find((r) => !r.ok);
    if (failed) {
      // Propagate the dependency failure so the mutation can be reconciled.
      if (onCacheError) onCacheError(failed.error, req);
      return failed.error;
    }
    // Successful invalidation drops any retained last known good entries.
    for (const k of resolvedKeys) forgetLastGood(k);
    return null;
  };

  if (when === 'before') {
    return async (req, _res, next) => {
      const context = buildCacheContext(req);
      await doInvalidate(req, context);
      next();
    };
  }

  // 'after' — invalidate once the response has been sent (once per request)
  return (req, res, next) => {
    let invalidated = false;
    res.on('finish', () => {
      if (!invalidated && res.statusCode >= 200 && res.statusCode < 300) {
        invalidated = true;
        const context = buildCacheContext(req);
        doInvalidate(req, context);
      }
    });
    next();
  };
}

function unique(values) {
  return [...new Set(values)];
}

// ── Convenience factories ─────────────────────────────────────────────────────

/** Cache a list endpoint (short TTL, tagged with a collection name). */
export const cacheList = (collection, ttl = TTL.LIST) => cacheResponse({ ttl, tags: [collection] });

/** Cache a detail endpoint (medium TTL, tagged with item + collection). */
export const cacheDetail = (collection, idFn, ttl = TTL.DETAIL) =>
  cacheResponse({
    ttl,
    tags: (req) => [collection, `${collection}:${idFn(req)}`],
  });

/** Invalidate a collection and optionally a specific item. */
export const invalidateCollection = (collection, idFn = null) =>
  invalidateOn({
    tags: (req) => [collection, ...(idFn ? [`${collection}:${idFn(req)}`] : [])],
  });
