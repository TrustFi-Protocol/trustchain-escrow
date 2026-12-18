import { AsyncResource } from 'node:async_hooks';
import express from 'express';
import adminAuth from '../middleware/adminAuth.js';
import complianceController from '../controllers/complianceController.js';
import complianceService from '../../services/complianceService.js';
import { errorsTotal } from '../../lib/metrics.js';
import auditService from '../../services/auditService.js';
import { getCurrentTenantId, isTenantScopeBypassed } from '../../lib/tenantContext.js';

const router = express.Router();

// Observe auth failures as well as controller responses. A closed connection
// leaves the outcome unknown. Check the resource before retrying any write.
router.use((req, res, next) => {
  // Keep Prisma's tenant context when the HTTP server emits finish/close.
  const record = AsyncResource.bind(() => {
    res.off('finish', record);
    res.off('close', record);
    const statusCode = res.writableFinished ? res.statusCode : 499;
    const input = res.locals.reportFilters ?? req.body?.filters ?? req.body ?? {};
    const field = (name, header) => {
      const value = input[name] ?? req.query[name] ?? req.get(header);
      return typeof value === 'string' ? value.slice(0, 128) : Number.isFinite(value) ? value : null;
    };
    const metadata = {
      tenant: req.tenant?.id ?? null,
      asset: field('assetId', 'x-asset-id') ?? field('asset', 'x-asset-code') ?? field('assetCode', 'x-asset-code'),
      fee: field('feeId', 'x-fee-id') ?? field('fee', 'x-fee-amount') ?? field('feeAmount', 'x-fee-amount'),
      settlement: field('settlementId', 'x-settlement-id') ?? field('settlement', 'x-settlement-id'),
      requestId: req.id,
      method: req.method,
      route: req.route?.path,
      resourceId: req.params?.id ?? req.params?.escrowId ?? req.params?.appealId ?? null,
      reconcileBeforeRetry: req.method !== 'GET' && (statusCode === 499 || statusCode >= 500),
    };
    if (statusCode >= 400) {
      req.log?.warn?.({ ...metadata, statusCode }, 'Compliance request failed');
      errorsTotal.inc({ type: `compliance_${statusCode}`, route: req.route?.path ?? 'compliance' });
    }
    void auditService.log({
      category: auditService.AuditCategory.REPORTING,
      action: 'COMPLIANCE_ACCESS',
      actor: req.admin?.adminId ?? req.adminId ?? 'anonymous',
      statusCode,
      metadata,
    });
  });
  res.once('finish', record);
  res.once('close', record);
  next();
});

router.use(adminAuth);
router.use((req, res, next) => {
  if (!req.admin?.adminId && !req.isAdmin) return res.status(403).json({ error: 'Access denied' });
  const tenant = req.tenant;
  if (!tenant?.id || !tenant.slug || tenant.status !== 'active' ||
      getCurrentTenantId() !== tenant.id || isTenantScopeBypassed()) {
    return res.status(403).json({ error: 'Access denied' });
  }
  for (const source of [req.admin, req.query, req.body, req.body?.filters]) {
    if ((source?.tenantId !== undefined && source.tenantId !== tenant.id) ||
        (source?.tenant !== undefined && source.tenant !== tenant.id && source.tenant !== tenant.slug)) {
      return res.status(403).json({ error: 'Access denied' });
    }
  }
  next();
});

// The service keeps job and schedule filters in memory by reference. Mark
// ownership on that object without exposing it in report JSON or CSV.
const owner = Symbol('complianceTenant');
function validateReport(req, res, next) {
  const schedule = !req.params.type;
  const type = schedule ? req.body?.type : req.params.type;
  const filters = schedule ? req.body?.filters ?? {} : req.query;
  if (schedule && (!type || !req.body?.format || !req.body?.frequency)) {
    return res.status(400).json({ error: 'type, format, and frequency are required' });
  }
  if (typeof type !== 'string' || typeof filters !== 'object' || Array.isArray(filters) ||
      req.body?.filters === null || Object.values(filters).some((v) => typeof v === 'object')) {
    return res.status(400).json({ error: 'Invalid report filters' });
  }
  const normalized = { ...filters };
  if (typeof normalized.format === 'string') normalized.format = normalized.format.toLowerCase();
  for (const key of ['asset', 'assetCode', 'assetId', 'feeId', 'settlementId', 'settlement']) {
    const value = normalized[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 128)) {
      return res.status(400).json({ error: `Invalid ${key}` });
    }
  }
  for (const fee of [normalized.fee, normalized.feeAmount]) {
    if (fee !== undefined && (!/^\d+(\.\d+)?$/.test(String(fee)) || !Number.isFinite(Number(fee)))) {
      return res.status(400).json({ error: 'Invalid fee amount' });
    }
  }
  if (normalized.to && Number.isNaN(Date.parse(normalized.to))) {
    return res.status(400).json({ error: 'Invalid "to" date' });
  }
  try {
    complianceService.validateFilters(type, normalized);
  } catch (err) {
    if (!(err instanceof Error) || !/^(Unsupported |Invalid |Filter |"from")/.test(err.message)) {
      return next(err);
    }
    return res.status(400).json({ error: err.message });
  }
  Object.defineProperty(normalized, owner, { value: req.tenant.id });
  if (schedule) req.body.filters = normalized;
  // Express 5 exposes req.query as a getter that reparses on every read.
  else Object.defineProperty(req, 'query', { value: normalized, configurable: true });
  next();
}

function requireJob(req, res, next) {
  const job = complianceService.getExportJob(req.params.id);
  if (job?.filters?.[owner] !== req.tenant.id) {
    return res.status(404).json({ error: 'Export job not found' });
  }
  res.locals.reportFilters = job.filters;
  next();
}

function requireSchedule(req, res, next) {
  const { schedules } = complianceService.listSchedules();
  const schedule = schedules.find((s) => s.id === req.params.id);
  if (schedule?.filters?.[owner] !== req.tenant.id) {
    return res.status(404).json({ error: 'Schedule not found' });
  }
  res.locals.reportFilters = schedule.filters;
  next();
}

// After a timeout poll the original job or inspect schedule history. Do not
// automatically create a second job or rerun a potentially completed report.

router.get('/reports/:type', validateReport, complianceController.generateReport);
router.get('/reports/:type/export', validateReport, complianceController.exportReport);
router.post('/reports/:type/export-jobs', validateReport, complianceController.startExportJob);
router.get('/export-jobs/:id', requireJob, complianceController.getExportJob);
router.get('/export-jobs/:id/download', requireJob, complianceController.downloadExportJob);
router.get('/schedules', (req, res) => {
  const { schedules, history } = complianceService.listSchedules();
  const visible = schedules.filter((s) => s.filters?.[owner] === req.tenant.id);
  const ids = new Set(visible.map((s) => s.id));
  res.json({ schedules: visible, history: history.filter((run) => ids.has(run.scheduleId)) });
});
router.post('/schedules', validateReport, complianceController.createSchedule);
router.post('/schedules/:id/run', requireSchedule, complianceController.runSchedule);
router.patch('/schedules/:id/disable', requireSchedule, complianceController.disableSchedule);

export default router;
