import express from 'express';
import { handleBatch } from '../controllers/batchController.js';
import { parsePagination, buildPaginatedResponse, paginationDocs } from '../../lib/pagination.js';

const router = express.Router();
const configured = Number(process.env.MAX_BATCH_SIZE);
const maxBatch = Number.isSafeInteger(configured) && configured > 0 ? configured : 20;

// Correlation only. Never use client-supplied metadata to authorise a request.
function context(req, source = req.body) {
  const id = (v) => typeof v === 'string' && v.length <= 128 && !/[\x00-\x1f]/.test(v)
    ? v : Number.isSafeInteger(v) ? v : null;
  return {
    asset: id(req.assetId ?? source?.assetId ?? source?.asset ?? req.get('x-asset-id')),
    fee: id(req.feeId ?? source?.feeId ?? source?.fee ?? req.get('x-fee-id')),
    tenant: id(req.tenantId ?? req.tenant?.id),
    settlement: id(req.settlementId ?? source?.settlementId ?? source?.settlement ?? req.get('x-settlement-id')),
  };
}

/**
 * POST /api/batch — array of { method, url, body?, headers? }.
 * No query: original ordered array, including per-item failures.
 * GET-only batches may opt into ?page=1&limit=20 (limit <= 100).
 * Resubmit the same ordered list for subsequent pages. Only the selected
 * requests run. MAX_BATCH_SIZE (default 20) still bounds the entire input.
 * After a timeout check settlement state before resubmitting any write.
 */
router.post('/', (req, res, next) => {
  const items = req.body;
  const { page, limit } = req.query;
  const paged = page !== undefined || limit !== undefined;
  const reject = (status, error) => {
    const fields = context(req);
    req.log?.warn?.({ requestId: req.id, status, ...fields }, error);
    return res.status(status).json({ error, fields });
  };

  if (!Array.isArray(items)) return reject(400, 'Request body must be an array.');
  if (items.length > maxBatch) {
    return reject(413, `Batch size ${items.length} exceeds maximum allowed (${maxBatch}).`);
  }
  if (items.some((item) => typeof item?.url !== 'string' || !item.url.startsWith('/')
    || (item.method !== undefined && typeof item.method !== 'string'))) {
    return reject(400, 'Each item requires a relative URL and an optional string method.');
  }

  let pagination;
  if (paged) {
    const valid = (v) => v === undefined || (typeof v === 'string'
      && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v)));
    if (!valid(page) || !valid(limit) || Number(limit) > paginationDocs.maxLimit
      || Number(page) > maxBatch) {
      return reject(400, 'Invalid batch page or limit.');
    }
    if (items.some((item) => (item.method ?? 'GET').toUpperCase() !== 'GET')) {
      return reject(400, 'Pagination requires a read-only GET batch.');
    }
    pagination = parsePagination(req.query);
    req.body = items.slice(pagination.skip, pagination.skip + pagination.limit);
  }

  const selected = req.body;
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.headersSent || res.destroyed) return res;
    if (!Array.isArray(body)) {
      if (res.statusCode < 500) return json(body);
      const fields = selected.map((item) => context(req, item.body));
      req.log?.warn?.({ requestId: req.id, fields }, 'Check batch outcomes before retry');
      return json({ ...body, fields });
    }
    body.forEach((result, index) => {
      if (result.success) return;
      result.fields = context(req, selected[index].body);
      req.log?.warn?.({ requestId: req.id, index: (pagination?.skip ?? 0) + index,
        code: result.failureCode, ...result.fields }, 'Batch item failed');
    });
    return json(paged ? buildPaginatedResponse(body, { ...pagination, total: items.length }) : body);
  };
  return handleBatch(req, res, next);
});

export default router;
