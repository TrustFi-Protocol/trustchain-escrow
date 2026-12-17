import complianceService from '../../services/complianceService.js';

const DEPENDENCY_TIMEOUT_MS = Number(process.env.COMPLIANCE_DEPENDENCY_TIMEOUT_MS ?? 15000);
const DEPENDENCY_MAX_ATTEMPTS = Number(process.env.COMPLIANCE_DEPENDENCY_MAX_ATTEMPTS ?? 2);
const RECONCILE_DELAY_MS = Number(process.env.COMPLIANCE_RECONCILE_DELAY_MS ?? 1000);

const dependencyMetrics = {
  events: new Map(),
  durations: new Map(),
  inflight: new Map(),
};

function metricKey(labels) {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}=${labels[key]}`)
    .join(',');
}

function incrementCounter(name, labels) {
  const key = `${name}|${metricKey(labels)}`;
  dependencyMetrics.events.set(key, (dependencyMetrics.events.get(key) ?? 0) + 1);
}

function observeDuration(name, labels, durationMs) {
  const key = `${name}|${metricKey(labels)}`;
  const entry = dependencyMetrics.durations.get(key) ?? { count: 0, sum: 0 };
  entry.count += 1;
  entry.sum += durationMs;
  dependencyMetrics.durations.set(key, entry);
}

function updateInflight(labels, delta) {
  const key = metricKey(labels);
  const next = (dependencyMetrics.inflight.get(key) ?? 0) + delta;
  if (next <= 0) {
    dependencyMetrics.inflight.delete(key);
  } else {
    dependencyMetrics.inflight.set(key, next);
  }
}

function getDependencyMetrics() {
  return {
    events: Object.fromEntries(dependencyMetrics.events),
    durations: Object.fromEntries(
      [...dependencyMetrics.durations.entries()].map(([key, value]) => [
        key,
        { count: value.count, sumMs: value.sum },
      ]),
    ),
    inflight: Object.fromEntries(dependencyMetrics.inflight),
  };
}

function normaliseIdentifier(value) {
  if (value === undefined || value === null || value === '') return 'unknown';
  return String(value);
}

function buildDependencyContext(req) {
  const params = req.params ?? {};
  const query = req.query ?? {};
  const body = req.body ?? {};
  return {
    asset: normaliseIdentifier(params.asset ?? query.asset ?? body.asset),
    fee: normaliseIdentifier(params.fee ?? query.fee ?? body.fee),
    tenant: normaliseIdentifier(
      params.tenant ?? params.tenantId ?? query.tenant ?? query.tenantId ?? body.tenant ?? body.tenantId,
    ),
    settlement: normaliseIdentifier(
      params.settlement ?? params.settlementId ?? query.settlement ?? query.settlementId ?? body.settlement ?? body.settlementId,
    ),
  };
}

function isTimeoutError(error) {
  if (!error) return false;
  if (error.code === 'ETIMEDOUT' || error.code === 'ESOCKETTIMEDOUT' || error.code === 'ECONNABORTED') {
    return true;
  }
  return /timeout|timed out/i.test(error.message ?? '');
}

function scheduleReconciliation(context, operation) {
  const reconcile = () => {
    try {
      const result = complianceService.reconcileInFlightOperations?.(context, operation);
      if (result && typeof result.catch === 'function') {
        result.catch((reconcileError) => {
          console.error(
            JSON.stringify({
              level: 'error',
              event: 'compliance_dependency_reconcile_failed',
              operation,
              ...context,
              errorCode: reconcileError?.code ?? 'UNKNOWN',
              error: reconcileError?.message,
            }),
          );
        });
      }
    } catch (reconcileError) {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'compliance_dependency_reconcile_failed',
          operation,
          ...context,
          errorCode: reconcileError?.code ?? 'UNKNOWN',
          error: reconcileError?.message,
        }),
      );
    }
  };

  if (RECONCILE_DELAY_MS > 0) {
    const timer = setTimeout(reconcile, RECONCILE_DELAY_MS);
    if (typeof timer.unref === 'function') timer.unref();
  } else {
    reconcile();
  }
}

async function runDependencyOperation(operation, context, fn) {
  const labels = { operation, ...context };
  const startedAt = Date.now();
  let attempt = 0;
  let lastError;

  updateInflight(labels, 1);
  try {
    while (attempt < DEPENDENCY_MAX_ATTEMPTS) {
      attempt += 1;
      try {
        const result = await Promise.race([
          Promise.resolve().then(fn),
          new Promise((_, reject) => {
            const timer = setTimeout(() => {
              const timeoutError = new Error(`Dependency timeout after ${DEPENDENCY_TIMEOUT_MS}ms`);
              timeoutError.code = 'ETIMEDOUT';
              reject(timeoutError);
            }, DEPENDENCY_TIMEOUT_MS);
            if (typeof timer.unref === 'function') timer.unref();
          }),
        ]);
        observeDuration('compliance_dependency_duration_ms', labels, Date.now() - startedAt);
        return result;
      } catch (error) {
        lastError = error;
        const retryable = isTimeoutError(error) || error?.retryable === true;
        if (!retryable || attempt >= DEPENDENCY_MAX_ATTEMPTS) break;
      }
    }

    const durationMs = Date.now() - startedAt;
    const errorCode = lastError?.code ?? (isTimeoutError(lastError) ? 'ETIMEDOUT' : 'DEPENDENCY_ERROR');
    incrementCounter('compliance_dependency_events_total', labels);
    observeDuration('compliance_dependency_duration_ms', labels, durationMs);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'compliance_dependency_failure',
        operation,
        ...context,
        attempts: attempt,
        errorCode,
        durationMs,
        error: lastError?.message,
      }),
    );
    scheduleReconciliation(context, operation);
    throw lastError;
  } finally {
    updateInflight(labels, -1);
  }
}

function getActor(req) {
  return req.user?.address ?? req.headers['x-admin-api-key']?.slice(0, 8) ?? 'admin';
}

const generateReport = async (req, res) => {
  const context = buildDependencyContext(req);
  try {
    const report = await runDependencyOperation('generateReport', context, () =>
      complianceService.generateReport(req.params.type, req.query, getActor(req), context),
    );
    res.json(report);
  } catch (error) {
    const code = error.message.startsWith('Unsupported') ? 400 : 500;
    res.status(code).json({ error: error.message });
  }
};

const exportReport = async (req, res) => {
  const context = buildDependencyContext(req);
  try {
    const format = (req.query.format ?? 'json').toLowerCase();
    const exportResult = await runDependencyOperation('exportReport', context, () =>
      complianceService.exportReport(req.params.type, format, req.query, getActor(req), context),
    );
    const filename = `compliance-${req.params.type}-${Date.now()}.${exportResult.extension}`;
    res.setHeader('Content-Type', exportResult.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(exportResult.body);
  } catch (error) {
    const code = error.message.startsWith('Unsupported') ? 400 : 500;
    res.status(code).json({ error: error.message });
  }
};

const startExportJob = (req, res) => {
  const context = buildDependencyContext(req);
  try {
    const format = (req.query.format ?? 'json').toLowerCase();
    const job = complianceService.startExportJob(req.params.type, format, req.query, getActor(req), context);
    res.status(202).json(job);
  } catch (error) {
    const code = error.message.startsWith('Unsupported') ? 400 : 500;
    res.status(code).json({ error: error.message });
  }
};

const getExportJob = (req, res) => {
  const job = complianceService.getExportJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Export job not found' });
  return res.json(job);
};

const downloadExportJob = (req, res) => {
  const job = complianceService.getExportJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Export job not found' });
  if (!job.ready) return res.status(409).json({ error: `Export job is ${job.status}` });
  const exportResult = complianceService.getExportJobResult(req.params.id);
  const filename = `compliance-${job.type}-${job.id}.${exportResult.extension}`;
  res.setHeader('Content-Type', exportResult.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(exportResult.body);
};

const createSchedule = async (req, res) => {
  const context = buildDependencyContext(req);
  try {
    const { type, format, frequency, filters } = req.body;
    if (!type || !format || !frequency) {
      return res.status(400).json({ error: 'type, format, and frequency are required' });
    }

    const schedule = await runDependencyOperation('createSchedule', context, () =>
      complianceService.createSchedule({
        type,
        format,
        frequency,
        filters,
        createdBy: getActor(req),
        context,
      }),
    );
    res.status(201).json(schedule);
  } catch (error) {
    const code = error.message.startsWith('Unsupported') ? 400 : 500;
    res.status(code).json({ error: error.message });
  }
};

const listSchedules = (_req, res) => {
  res.json(complianceService.listSchedules());
};

const runSchedule = async (req, res) => {
  const context = buildDependencyContext(req);
  try {
    const schedule = complianceService.getSchedule(req.params.id);
    const run = await runDependencyOperation('runSchedule', context, () =>
      complianceService.runScheduledReport(schedule, getActor(req), context),
    );
    res.json(run);
  } catch (error) {
    const code = error.message === 'Schedule not found' ? 404 : 500;
    res.status(code).json({ error: error.message });
  }
};

const disableSchedule = async (req, res) => {
  const context = buildDependencyContext(req);
  try {
    const schedule = await runDependencyOperation('disableSchedule', context, () =>
      complianceService.disableSchedule(req.params.id, getActor(req), context),
    );
    res.json(schedule);
  } catch (error) {
    const code = error.message === 'Schedule not found' ? 404 : 500;
    res.status(code).json({ error: error.message });
  }
};

export default {
  generateReport,
  exportReport,
  startExportJob,
  getExportJob,
  downloadExportJob,
  createSchedule,
  listSchedules,
  runSchedule,
  disableSchedule,
  getDependencyMetrics,
};
