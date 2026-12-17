'use strict';

/**
 * Regression tests for the TrustFi multi-asset retry path in tenantController.
 *
 * Covers:
 *  - bounded retries with per-attempt timeout handling
 *  - reconciliation re-reading authoritative state before reporting failure
 *  - cache invalidation for tenant/asset/settlement keys on retry success,
 *    terminal failure, and timeout
 *  - correlated identifiers (tenant, asset, fee, settlement) in logs and errors
 *  - invalid input and dependency failures preserving existing error conventions
 */

const path = require('path');

const CONTROLLER_PATH = path.resolve(__dirname, '..', 'tenantController.js');

const TENANT_ID = 'tenant-9f1c2a';
const ASSET_ID = 'asset-usdc-erc20';
const FEE_ID = 'fee-0.25pct';
const SETTLEMENT_ID = 'settlement-7b3d91';
const OPERATION_ID = 'op-retry-4a2f';

const CORRELATED_IDS = {
  tenantId: TENANT_ID,
  assetId: ASSET_ID,
  feeId: FEE_ID,
  settlementId: SETTLEMENT_ID,
};

function makeError(message, code) {
  const err = new Error(message);
  if (code) {
    err.code = code;
  }
  return err;
}

function makeLogger() {
  const entries = [];
  const record = (level) => (message, meta) => {
    entries.push({ level, message, meta });
  };
  return {
    entries,
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
}

function makeCache() {
  const invalidated = [];
  return {
    invalidated,
    invalidate: jest.fn(async (key) => {
      invalidated.push(key);
    }),
  };
}

function makeRetryOptions(overrides = {}) {
  return {
    maxAttempts: 3,
    attemptTimeoutMs: 50,
    backoffMs: 1,
    ...overrides,
  };
}

function makePayload(overrides = {}) {
  return {
    tenantId: TENANT_ID,
    assetId: ASSET_ID,
    feeId: FEE_ID,
    settlementId: SETTLEMENT_ID,
    operationId: OPERATION_ID,
    amount: '1000.00',
    ...overrides,
  };
}

function loadController() {
  jest.resetModules();
  // eslint-disable-next-line global-require, import/no-dynamic-require
  return require(CONTROLLER_PATH);
}

function findRetryHandler(controller) {
  const candidates = [
    'retryMultiAssetOperation',
    'retryOperation',
    'retrySettlement',
    'executeWithRetry',
  ];
  for (const name of candidates) {
    if (typeof controller[name] === 'function') {
      return { name, fn: controller[name] };
    }
  }
  if (controller.default && typeof controller.default === 'object') {
    for (const name of candidates) {
      if (typeof controller.default[name] === 'function') {
        return { name, fn: controller.default[name] };
      }
    }
  }
  return null;
}

function collectLogText(logger) {
  return logger.entries
    .map((entry) => `${entry.message} ${JSON.stringify(entry.meta || {})}`)
    .join('\n');
}

function expectCorrelatedIds(value, label) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  expect(serialized).toContain(TENANT_ID);
  expect(serialized).toContain(ASSET_ID);
  expect(serialized).toContain(SETTLEMENT_ID);
  expect(serialized).toContain(FEE_ID);
  if (label) {
    // eslint-disable-next-line no-console
    console.debug(`correlated ids check: ${label}`);
  }
}

describe('tenantController TrustFi multi-asset retry path', () => {
  let controller;
  let retryHandler;

  beforeEach(() => {
    controller = loadController();
    retryHandler = findRetryHandler(controller);
  });

  test('exposes a retry handler for multi-asset operations', () => {
    expect(retryHandler).not.toBeNull();
    expect(typeof retryHandler.fn).toBe('function');
  });

  test('bounds retries and applies per-attempt timeout handling', async () => {
    const logger = makeLogger();
    const cache = makeCache();
    const dependency = jest.fn(
      () =>
        new Promise((resolve) => {
          // Never resolves: forces the per-attempt timeout path.
          setTimeout(resolve, 10_000);
        })
    );

    const options = makeRetryOptions({ maxAttempts: 3, attemptTimeoutMs: 20 });

    let result;
    let caught;
    try {
      result = await retryHandler.fn(makePayload(), {
        logger,
        cache,
        dependency,
        retry: options,
      });
    } catch (err) {
      caught = err;
    }

    expect(dependency).toHaveBeenCalledTimes(options.maxAttempts);
    expect(caught || result).toBeDefined();

    const failure = caught || result;
    const serialized = JSON.stringify(failure);
    expect(serialized).toMatch(/timeout|timed out/i);
    expectCorrelatedIds(serialized, 'timeout failure');
  });

  test('reconciles by re-reading authoritative state before reporting failure', async () => {
    const logger = makeLogger();
    const cache = makeCache();

    const dependency = jest.fn(async () => {
      throw makeError('upstream settlement unavailable', 'DEPENDENCY_FAILURE');
    });

    const readAuthoritativeState = jest.fn(async () => ({
      tenantId: TENANT_ID,
      assetId: ASSET_ID,
      feeId: FEE_ID,
      settlementId: SETTLEMENT_ID,
      status: 'pending',
      reconciled: true,
    }));

    const options = makeRetryOptions({ maxAttempts: 2, attemptTimeoutMs: 50 });

    let caught;
    try {
      await retryHandler.fn(makePayload(), {
        logger,
        cache,
        dependency,
        readAuthoritativeState,
        retry: options,
      });
    } catch (err) {
      caught = err;
    }

    expect(readAuthoritativeState).toHaveBeenCalled();
    expect(readAuthoritativeState).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        assetId: ASSET_ID,
        settlementId: SETTLEMENT_ID,
      })
    );
    expect(caught).toBeDefined();
    expectCorrelatedIds(caught, 'reconciled failure');
  });

  test('invalidates tenant, asset, and settlement cache keys on retry success', async () => {
    const logger = makeLogger();
    const cache = makeCache();

    let attempts = 0;
    const dependency = jest.fn(async () => {
      attempts += 1;
      if (attempts < 2) {
        throw makeError('transient failure', 'TRANSIENT');
      }
      return {
        tenantId: TENANT_ID,
        assetId: ASSET_ID,
        feeId: FEE_ID,
        settlementId: SETTLEMENT_ID,
        status: 'settled',
      };
    });

    const result = await retryHandler.fn(makePayload(), {
      logger,
      cache,
      dependency,
      retry: makeRetryOptions({ maxAttempts: 3, attemptTimeoutMs: 50 }),
    });

    expect(dependency).toHaveBeenCalledTimes(2);
    expect(result).toBeDefined();

    const invalidated = cache.invalidated.join('\n');
    expect(invalidated).toContain(TENANT_ID);
    expect(invalidated).toContain(ASSET_ID);
    expect(invalidated).toContain(SETTLEMENT_ID);

    const logText = collectLogText(logger);
    expectCorrelatedIds(logText, 'retry success logs');
  });

  test('invalidates cache keys on terminal failure', async () => {
    const logger = makeLogger();
    const cache = makeCache();

    const dependency = jest.fn(async () => {
      throw makeError('permanent settlement rejection', 'SETTLEMENT_REJECTED');
    });

    const readAuthoritativeState = jest.fn(async () => ({
      tenantId: TENANT_ID,
      assetId: ASSET_ID,
      feeId: FEE_ID,
      settlementId: SETTLEMENT_ID,
      status: 'failed',
    }));

    let caught;
    try {
      await retryHandler.fn(makePayload(), {
        logger,
        cache,
        dependency,
        readAuthoritativeState,
        retry: makeRetryOptions({ maxAttempts: 2, attemptTimeoutMs: 50 }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(dependency).toHaveBeenCalledTimes(2);

    const invalidated = cache.invalidated.join('\n');
    expect(invalidated).toContain(TENANT_ID);
    expect(invalidated).toContain(ASSET_ID);
    expect(invalidated).toContain(SETTLEMENT_ID);

    const logText = collectLogText(logger);
    expectCorrelatedIds(logText, 'terminal failure logs');
    expectCorrelatedIds(caught, 'terminal failure error');
  });

  test('invalidates cache keys on timeout', async () => {
    const logger = makeLogger();
    const cache = makeCache();

    const dependency = jest.fn(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, 10_000);
        })
    );

    let caught;
    try {
      await retryHandler.fn(makePayload(), {
        logger,
        cache,
        dependency,
        retry: makeRetryOptions({ maxAttempts: 1, attemptTimeoutMs: 20 }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();

    const invalidated = cache.invalidated.join('\n');
    expect(invalidated).toContain(TENANT_ID);
    expect(invalidated).toContain(ASSET_ID);
    expect(invalidated).toContain(SETTLEMENT_ID);

    const logText = collectLogText(logger);
    expectCorrelatedIds(logText, 'timeout logs');
  });

  test('rejects invalid input without invoking the dependency or losing context', async () => {
    const logger = makeLogger();
    const cache = makeCache();
    const dependency = jest.fn();

    const invalidPayload = makePayload({ assetId: undefined, settlementId: '' });

    let caught;
    try {
      await retryHandler.fn(invalidPayload, {
        logger,
        cache,
        dependency,
        retry: makeRetryOptions(),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(dependency).not.toHaveBeenCalled();

    const serialized = JSON.stringify({
      message: caught.message,
      code: caught.code,
      status: caught.status,
    });
    expect(serialized).toMatch(/invalid|required|missing/i);
    expect(serialized).toContain(TENANT_ID);
  });

  test('preserves existing error conventions on dependency failure', async () => {
    const logger = makeLogger();
    const cache = makeCache();

    const dependency = jest.fn(async () => {
      throw makeError('dependency unavailable', 'DEPENDENCY_FAILURE');
    });

    let caught;
    try {
      await retryHandler.fn(makePayload(), {
        logger,
        cache,
        dependency,
        retry: makeRetryOptions({ maxAttempts: 1, attemptTimeoutMs: 50 }),
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(caught).toBeInstanceOf(Error);
    expect(caught.code).toBeDefined();
    expectCorrelatedIds(caught, 'dependency failure error');
  });
});