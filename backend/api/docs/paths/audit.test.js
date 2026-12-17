'use strict';

const fs = require('fs');
const path = require('path');

const AUDIT_PATH_FILE = path.join(__dirname, 'audit.js');

function loadAuditPathModule() {
  // Clear require cache so the test always reads the current file content.
  delete require.cache[require.resolve(AUDIT_PATH_FILE)];
  return require(AUDIT_PATH_FILE);
}

function collectStrings(value, acc = []) {
  if (value == null) return acc;
  if (typeof value === 'string') {
    acc.push(value);
    return acc;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    acc.push(String(value));
    return acc;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => collectStrings(item, acc));
    return acc;
  }
  if (typeof value === 'object') {
    Object.keys(value).forEach((key) => {
      acc.push(key);
      collectStrings(value[key], acc);
    });
  }
  return acc;
}

function findParameter(params, name) {
  if (!Array.isArray(params)) return undefined;
  return params.find((p) => p && (p.name === name || (p.$ref && String(p.$ref).endsWith(`/${name}`))));
}

function resolveSchema(param) {
  if (!param) return undefined;
  if (param.schema) return param.schema;
  if (param.type) return param;
  return undefined;
}

describe('audit API documentation contract (#767)', () => {
  let auditPath;
  let getOperation;
  let rawSource;

  beforeAll(() => {
    rawSource = fs.readFileSync(AUDIT_PATH_FILE, 'utf8');
    auditPath = loadAuditPathModule();
  });

  it('exports a path item documenting GET /api/audit', () => {
    expect(auditPath).toBeDefined();
    expect(typeof auditPath).toBe('object');
    getOperation = auditPath.get;
    expect(getOperation).toBeDefined();
    expect(typeof getOperation).toBe('object');
  });

  it('documents page and limit query parameters with explicit bounds', () => {
    const params = getOperation.parameters || [];
    const page = findParameter(params, 'page');
    const limit = findParameter(params, 'limit');

    expect(page).toBeDefined();
    expect(limit).toBeDefined();

    const pageSchema = resolveSchema(page);
    const limitSchema = resolveSchema(limit);

    expect(pageSchema).toBeDefined();
    expect(limitSchema).toBeDefined();

    // page: minimum 1
    expect(pageSchema.minimum).toBe(1);
    // limit: minimum 1, maximum 200
    expect(limitSchema.minimum).toBe(1);
    expect(limitSchema.maximum).toBe(200);
  });

  it('documents a 400 validation error response', () => {
    const responses = getOperation.responses || {};
    const badRequest = responses['400'] || responses[400];
    expect(badRequest).toBeDefined();
    const description = badRequest.description || '';
    expect(String(description).toLowerCase()).toMatch(/valid|invalid|bad request|400/);
  });

  it('documents retry, timeout, and in-flight reconciliation semantics', () => {
    const haystack = collectStrings(getOperation).join(' ').toLowerCase();
    const source = rawSource.toLowerCase();

    const combined = `${haystack} ${source}`;

    expect(combined).toMatch(/retry|retries|retried/);
    expect(combined).toMatch(/timeout|timed out|time out/);
    expect(combined).toMatch(/reconcil/);
    expect(combined).toMatch(/in-flight|in flight|inflight/);
  });

  it('documents error/log context including asset, fee, tenant, and settlement identifiers together', () => {
    const haystack = collectStrings(getOperation).join(' ').toLowerCase();
    const source = rawSource.toLowerCase();
    const combined = `${haystack} ${source}`;

    expect(combined).toMatch(/asset/);
    expect(combined).toMatch(/fee/);
    expect(combined).toMatch(/tenant/);
    expect(combined).toMatch(/settlement/);
  });
});