import fs from 'fs';
import path from 'path';
import pino from 'pino';
import pinoHttp from 'pino-http';
import { randomUUID } from 'crypto';
import rfs from 'rotating-file-stream';
import * as Sentry from './sentry.js';

const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const LOG_DIR = process.env.LOG_DIR || 'logs';
const LOG_FILE = process.env.LOG_FILE_NAME || 'api.log';
const LOG_ROTATION_PERIOD = process.env.LOG_ROTATION_PERIOD || '1d';
const LOG_ROTATION_MAX_SIZE = process.env.LOG_ROTATION_MAX_SIZE || '1G';
const LOG_RETENTION_DAYS = Number(process.env.LOG_RETENTION_DAYS || '30');

const resolvedLogDir = path.resolve(process.cwd(), LOG_DIR);
if (!fs.existsSync(resolvedLogDir)) {
  fs.mkdirSync(resolvedLogDir, { recursive: true });
}

const rotatingStream = rfs.createStream(LOG_FILE, {
  interval: LOG_ROTATION_PERIOD,
  maxSize: LOG_ROTATION_MAX_SIZE,
  maxFiles: LOG_RETENTION_DAYS,
  path: resolvedLogDir,
  compress: 'gzip',
});

const redactPaths = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["set-cookie"]',
  'req.headers["x-admin-api-key"]',
  'req.body.password',
  'req.body.private_key',
  'req.body.secret_key',
  'req.body.seed',
  'req.body.mnemonic',
  'req.body.assetSecret',
  'req.body.asset_secret',
  'req.body.settlementSecret',
  'req.body.settlement_secret',
  'req.body.feeSecret',
  'req.body.fee_secret',
  'req.body.tenantSecret',
  'req.body.tenant_secret',
  'req.body.apiKey',
  'req.body.api_key',
  'req.body.signature',
  'req.body.signedTransaction',
  'req.body.signed_transaction',
  'req.body.xdr',
  'req.body.transactionXdr',
  'req.body.transaction_xdr',
  'req.body.operationContext.assetSecret',
  'req.body.operationContext.asset_secret',
  'req.body.operationContext.settlementSecret',
  'req.body.operationContext.settlement_secret',
  'req.body.operationContext.feeSecret',
  'req.body.operationContext.fee_secret',
  'req.body.operationContext.tenantSecret',
  'req.body.operationContext.tenant_secret',
  'req.body.operationContext.apiKey',
  'req.body.operationContext.api_key',
  'req.body.operationContext.signature',
  'req.body.operationContext.signedTransaction',
  'req.body.operationContext.signed_transaction',
  'req.body.operationContext.xdr',
  'req.body.operationContext.transactionXdr',
  'req.body.operationContext.transaction_xdr',
  'req.body.operationContext.authorization',
  'req.body.operationContext.cookie',
  'req.body.operationContext.password',
  'req.body.operationContext.private_key',
  'req.body.operationContext.secret_key',
  'req.body.operationContext.seed',
  'req.body.operationContext.mnemonic',
  'operationContext.assetSecret',
  'operationContext.asset_secret',
  'operationContext.settlementSecret',
  'operationContext.settlement_secret',
  'operationContext.feeSecret',
  'operationContext.fee_secret',
  'operationContext.tenantSecret',
  'operationContext.tenant_secret',
  'operationContext.apiKey',
  'operationContext.api_key',
  'operationContext.signature',
  'operationContext.signedTransaction',
  'operationContext.signed_transaction',
  'operationContext.xdr',
  'operationContext.transactionXdr',
  'operationContext.transaction_xdr',
  'operationContext.authorization',
  'operationContext.cookie',
  'operationContext.password',
  'operationContext.private_key',
  'operationContext.secret_key',
  'operationContext.seed',
  'operationContext.mnemonic',
];

const OPERATION_CONTEXT_ID_FIELDS = [
  'assetId',
  'asset_id',
  'assetCode',
  'asset_code',
  'assetIssuer',
  'asset_issuer',
  'feeId',
  'fee_id',
  'feeAssetId',
  'fee_asset_id',
  'feeAmount',
  'fee_amount',
  'feeBps',
  'fee_bps',
  'tenantId',
  'tenant_id',
  'settlementId',
  'settlement_id',
  'settlementStatus',
  'settlement_status',
  'operationId',
  'operation_id',
  'idempotencyKey',
  'idempotency_key',
  'attempt',
  'maxAttempts',
  'max_attempts',
  'timeoutMs',
  'timeout_ms',
  'reconciliationStatus',
  'reconciliation_status',
];

/**
 * Normalizes a multi-asset operation context so asset, fee, tenant, and
 * settlement identifiers are always logged together. Only identifier-like
 * fields are copied; any secret-bearing fields are dropped (and are also
 * covered by the pino redact paths above).
 */
export function normalizeOperationContext(context) {
  if (!context || typeof context !== 'object') return null;

  const normalized = {};
  for (const field of OPERATION_CONTEXT_ID_FIELDS) {
    const value = context[field];
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') continue;
    normalized[field] = value;
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

export const logger = pino(
  {
    level: LOG_LEVEL,
    redact: {
      paths: redactPaths,
      censor: '[REDACTED]',
    },
    base: {
      service: 'stellar-trust-escrow-backend',
      env: process.env.NODE_ENV || 'development',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  },
  rotatingStream,
);

const pinoRequestLogger = pinoHttp({
  logger,
  genReqId: (req) => {
    const headerId = req.headers['x-request-id'] || req.headers['x-correlation-id'];
    return headerId || randomUUID();
  },
  customLogLevel: (req, res, err) => {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    if (res.statusCode >= 300) return 'debug';
    return 'info';
  },
  customSuccessMessage: 'request completed',
  customErrorMessage: 'request errored',
  serializers: {
    req: (req) => ({
      id: req.id,
      method: req.method,
      url: req.url,
      headers: req.headers,
      params: req.params,
      query: req.query,
      body: req.body,
    }),
    res: pino.stdSerializers.res,
  },
  customProps: (req, res) => {
    const userId = req.user?.userId || null;
    const tenantId = req.tenant?.id || null;
    const operationContext = normalizeOperationContext(
      req.operationContext || req.body?.operationContext || req.body?.operation_context,
    );
    const contextTenantId =
      operationContext?.tenantId ?? operationContext?.tenant_id ?? null;
    const effectiveTenantId = tenantId ?? contextTenantId;

    if (process.env.SENTRY_DSN) {
      Sentry.configureScope((scope) => {
        scope.setTag('request_id', req.id);
        if (userId) scope.setUser({ id: String(userId) });
        if (effectiveTenantId) scope.setTag('tenant_id', String(effectiveTenantId));
        if (operationContext) {
          scope.setExtra('operationContext', operationContext);
        }
        scope.setExtra('endpoint', req.originalUrl);
      });

      Sentry.addBreadcrumb({
        category: 'http',
        message: `${req.method} ${req.originalUrl}`,
        data: {
          statusCode: res?.statusCode,
          requestId: req.id,
          userId,
          tenantId: effectiveTenantId,
          ...(operationContext || {}),
        },
        level: 'info',
      });
    }

    return {
      requestId: req.id,
      userId,
      tenantId: effectiveTenantId,
      ...(operationContext ? { operationContext } : {}),
      endpoint: req.originalUrl,
      method: req.method,
      status: res.statusCode,
      durationMs: res.responseTime,
    };
  },
});

export function requestLogger(req, res, next) {
  pinoRequestLogger(req, res, () => {
    if (req.id) {
      res.setHeader('X-Request-Id', req.id);
    }
    next();
  });
}
