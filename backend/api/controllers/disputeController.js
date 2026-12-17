/**
 * Dispute Controller
 *
 * Handles dispute resolution, evidence management, and appeals.
 * Evidence files are stored on IPFS with virus scanning and thumbnail generation.
 */

import prisma from '../../lib/prisma.js';
import { buildPaginatedResponse, parsePagination } from '../../lib/pagination.js';
import { uploadEvidence } from '../middleware/fileUpload.js';
import ipfsService from '../../services/ipfsService.js';
import { broadcastToDispute } from '../websocket/handlers.js';
import { verifyFile, merkleRoot, hashFile } from '../../services/ipfsHashService.js';
import { validateAppealDeadline } from '../../services/disputeResolution.js';

/**
 * List and get handlers assume query/params are already validated by
 * `validate(disputeListQueryRules)` and `validate(disputeEscrowIdParamRules)`.
 */

// ---------------------------------------------------------------------------
// TrustFi dependency timeout / retry / reconciliation policy
// ---------------------------------------------------------------------------

const DEPENDENCY_TIMEOUT_MS = Number(process.env.DISPUTE_DEPENDENCY_TIMEOUT_MS) || 5000;
const DEPENDENCY_MAX_RETRIES = Number(process.env.DISPUTE_DEPENDENCY_MAX_RETRIES) || 2;
const DEPENDENCY_RETRY_BASE_DELAY_MS = Number(process.env.DISPUTE_DEPENDENCY_RETRY_DELAY_MS) || 100;

const RETRYABLE_ERROR_CODES = new Set([
  'DEPENDENCY_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'P1001',
  'P1002',
  'P1017',
]);

class DependencyTimeoutError extends Error {
  constructor(message, context, cause) {
    super(message);
    this.name = 'DependencyTimeoutError';
    this.code = 'DEPENDENCY_TIMEOUT';
    this.retryable = true;
    this.context = context;
    this.cause = cause;
  }
}

class InvalidInputError extends Error {
  constructor(message, context) {
    super(message);
    this.name = 'InvalidInputError';
    this.code = 'INVALID_INPUT';
    this.retryable = false;
    this.context = context;
  }
}

const isRetryableDependencyError = (error) => {
  if (!error) return false;
  if (error instanceof InvalidInputError) return false;
  if (error.retryable === false) return false;
  if (error instanceof DependencyTimeoutError) return true;
  if (error.code && RETRYABLE_ERROR_CODES.has(error.code)) return true;
  return false;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Assemble the TrustFi context (asset, fee, tenant, settlement/escrow, dispute,
 * correlation) so every log line and error on the dependency path carries the
 * same identifiers.
 */
const buildTrustFiContext = (req, dispute, escrow, extra = {}) => {
  const resolvedEscrow = escrow || dispute?.escrow || null;
  const tenantId = req?.tenant?.id ?? dispute?.tenantId ?? resolvedEscrow?.tenantId ?? null;
  const settlementId =
    resolvedEscrow?.id ?? resolvedEscrow?.escrowId ?? dispute?.escrowId ?? extra.settlementId ?? null;

  return {
    tenantId,
    assetAddress: resolvedEscrow?.tokenAddress ?? extra.assetAddress ?? null,
    assetSymbol: resolvedEscrow?.tokenSymbol ?? extra.assetSymbol ?? null,
    feeAmount: resolvedEscrow?.feeAmount ?? extra.feeAmount ?? null,
    feeBps: resolvedEscrow?.feeBps ?? extra.feeBps ?? null,
    settlementId: settlementId !== null && settlementId !== undefined ? String(settlementId) : null,
    escrowId: settlementId !== null && settlementId !== undefined ? String(settlementId) : null,
    disputeId: dispute?.id ?? extra.disputeId ?? null,
    correlationId:
      req?.correlationId ??
      req?.headers?.['x-correlation-id'] ??
      req?.headers?.['x-request-id'] ??
      extra.correlationId ??
      null,
  };
};

const emitDependencyMetric = (metric, context, details = {}) => {
  const payload = {
    metric,
    ...context,
    ...details,
    timestamp: new Date().toISOString(),
  };
  // Structured single-line metric for log aggregation.
  console.warn(`[trustfi-metric] ${JSON.stringify(payload)}`);
  return payload;
};

const logDependencyError = (message, context, error, details = {}) => {
  console.error(
    JSON.stringify({
      level: 'error',
      message,
      ...context,
      ...details,
      error: error
        ? { name: error.name, code: error.code, message: error.message }
        : undefined,
      timestamp: new Date().toISOString(),
    }),
  );
};

/**
 * Wrap a dependency call with an explicit timeout and bounded retry policy.
 * Retryable timeouts are retried with exponential backoff; invalid input and
 * non-retryable errors fail fast.
 */
const withDependencyTimeout = async (operation, fn, context, options = {}) => {
  const timeoutMs = options.timeoutMs ?? DEPENDENCY_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEPENDENCY_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEPENDENCY_RETRY_BASE_DELAY_MS;

  let attempt = 0;
  let lastError;

  while (attempt <= maxRetries) {
    attempt += 1;
    let timer;
    try {
      const result = await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new DependencyTimeoutError(
                `Dependency "${operation}" timed out after ${timeoutMs}ms`,
                context,
              ),
            );
          }, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      return result;
    } catch (error) {
      clearTimeout(timer);
      lastError = error;

      if (!isRetryableDependencyError(error)) {
        logDependencyError(`Dependency "${operation}" failed (non-retryable)`, context, error, {
          operation,
          attempt,
        });
        throw error;
      }

      emitDependencyMetric('dispute_dependency_timeout', context, {
        operation,
        attempt,
        maxRetries,
        timeoutMs,
        errorCode: error.code,
      });

      if (attempt > maxRetries) {
        break;
      }

      emitDependencyMetric('dispute_dependency_retry', context, {
        operation,
        attempt,
        nextAttempt: attempt + 1,
        delayMs: baseDelayMs * 2 ** (attempt - 1),
      });

      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }

  logDependencyError(`Dependency "${operation}" exhausted retries`, context, lastError, {
    operation,
    attempts: attempt,
  });
  throw lastError;
};

/**
 * Record an in-flight operation marker before a potentially committing call so
 * that a timeout can be reconciled against persisted state instead of silently
 * dropping the operation.
 */
const beginInFlightOperation = (operation, context, details = {}) => {
  const marker = {
    operation,
    ...context,
    ...details,
    startedAt: new Date().toISOString(),
  };
  console.warn(`[trustfi-inflight] ${JSON.stringify(marker)}`);
  return marker;
};

const reconcileInFlightOperation = async (operation, context, marker, verify) => {
  let persisted = null;
  try {
    persisted = await verify();
  } catch (verifyError) {
    logDependencyError(`Reconciliation read failed for "${operation}"`, context, verifyError, {
      operation,
      startedAt: marker?.startedAt,
    });
    emitDependencyMetric('dispute_reconciliation_failed', context, {
      operation,
      startedAt: marker?.startedAt,
    });
    return { reconciled: false, persisted: null };
  }

  const reconciled = Boolean(persisted);
  emitDependencyMetric(
    reconciled ? 'dispute_reconciliation_confirmed' : 'dispute_reconciliation_pending',
    context,
    { operation, startedAt: marker?.startedAt },
  );
  return { reconciled, persisted };
};
=======

const VALID_DISPUTE_SORT_FIELDS = new Set(['raisedAt', 'resolvedAt', 'id']);
const VALID_SORT_ORDERS = new Set(['asc', 'desc']);

const DISPUTE_MAX_LIMIT = 50;

const listDisputes = async (req, res) => {
  try {
    const { page, skip } = parsePagination(req.query);
    const limit = Math.min(parsePagination(req.query).limit, DISPUTE_MAX_LIMIT);
    const {
      status,
      raisedBy,
      dateFrom,
      dateTo,
      sortBy = 'raisedAt',
      sortOrder = 'desc',
    } = req.query;

    if (!VALID_DISPUTE_SORT_FIELDS.has(sortBy)) {
      return res.status(400).json({
        error: 'Invalid sortBy value',
        allowed: [...VALID_DISPUTE_SORT_FIELDS],
      });
    }
    if (!VALID_SORT_ORDERS.has(sortOrder)) {
      return res.status(400).json({
        error: 'Invalid sortOrder value',
        allowed: [...VALID_SORT_ORDERS],
      });
    }

    if (dateFrom && isNaN(Date.parse(dateFrom))) {
      return res.status(400).json({ error: 'dateFrom must be a valid ISO date string' });
    }
    if (dateTo && isNaN(Date.parse(dateTo))) {
      return res.status(400).json({ error: 'dateTo must be a valid ISO date string' });
    }
    if (dateFrom && dateTo && new Date(dateFrom) > new Date(dateTo)) {
      return res.status(400).json({ error: 'dateFrom must not be after dateTo' });
    }

    const where = {
      tenantId: req.tenant.id,
    };

    if (status === 'resolved') {
      where.resolvedAt = { not: null };
    } else if (status === 'unresolved') {
      where.resolvedAt = null;
    }

    if (raisedBy) where.raisedByAddress = raisedBy;
    if (dateFrom || dateTo) {
      where.raisedAt = {};
      if (dateFrom) where.raisedAt.gte = new Date(dateFrom);
      if (dateTo) where.raisedAt.lte = new Date(dateTo);
    }

    const [disputes, total] = await Promise.all([
      prisma.dispute.findMany({
        where,
        include: {
          escrow: {
            select: {
              clientAddress: true,
              freelancerAddress: true,
              totalAmount: true,
              status: true,
            },
          },
          evidence: {
            select: {
              id: true,
              evidenceType: true,
              submittedBy: true,
              submittedAt: true,
              filename: true,
              ipfsCid: true,
              thumbnailCid: true,
              scanStatus: true,
            },
            orderBy: { submittedAt: 'desc' },
          },
          _count: {
            select: { evidence: true, appeals: true },
          },
        },
        orderBy: { [sortBy]: sortOrder },
        skip,
        take: limit,
      }),
      prisma.dispute.count({ where }),
    ]);

    const response = buildPaginatedResponse(disputes, {
      total,
      page,
      limit,
    });

    res.json(response);
  } catch (error) {
    console.error('Error listing disputes:', error);
    res.status(500).json({ error: 'Failed to list disputes' });
  }
};

const getDispute = async (req, res) => {
  try {
    const { escrowId } = req.params;
    const escrowIdBigInt = BigInt(escrowId);

    const dispute = await prisma.dispute.findFirst({
      where: {
        escrowId: escrowIdBigInt,
        tenantId: req.tenant.id,
      },
      include: {
        escrow: {
          select: {
            clientAddress: true,
            freelancerAddress: true,
            arbiterAddress: true,
            tokenAddress: true,
            totalAmount: true,
            remainingBalance: true,
            status: true,
            deadline: true,
            createdAt: true,
          },
        },
        evidence: {
          include: {
            _count: true,
          },
          orderBy: { submittedAt: 'desc' },
        },
        appeals: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!dispute) {
      return res.status(404).json({ error: 'Dispute not found' });
    }

    const evidenceWithUrls = await Promise.all(
      dispute.evidence.map(async (evidence) => {
        const evidenceData = { ...evidence };
        if (evidence.ipfsCid) {
          evidenceData.fileUrl = await ipfsService.getFileUrl(evidence.ipfsCid);
        }
        if (evidence.thumbnailCid) {
          evidenceData.thumbnailUrl = await ipfsService.getFileUrl(evidence.thumbnailCid);
        }
        return evidenceData;
      }),
    );

    res.json({
      ...dispute,
      evidence: evidenceWithUrls,
    });
  } catch (error) {
    console.error('Error getting dispute:', error);
    res.status(500).json({ error: 'Failed to get dispute' });
  }
};

const postEvidence = async (req, res) => {
  const dispute = req.dispute;
  const context = buildTrustFiContext(req, dispute);
  try {
    const { description, role } = req.body;
    const userAddress = req.userAddress; // set by validateDisputeAccess in fileUpload middleware

    if (!userAddress) {
      return res.status(401).json({ error: 'User not authenticated' });
    }

    const uploadResults = req.ipfsUploadResults || [];
    const scanResults = req.virusScanResults || [];

    if (uploadResults.length === 0 && !description) {
      return res.status(400).json({
        error: 'No evidence provided',
        message: 'Either files or text description is required',
      });
    }

    const evidenceRecords = [];

    for (const uploadResult of uploadResults) {
      const scanResult = scanResults.find((s) => s.originalname === uploadResult.originalname);
      const marker = beginInFlightOperation('postEvidence.create', context, {
        filename: uploadResult.originalname,
        ipfsCid: uploadResult.ipfsCid,
      });

      let evidenceRecord;
      try {
        evidenceRecord = await withDependencyTimeout(
          'prisma.disputeEvidence.create',
          () =>
            prisma.disputeEvidence.create({
              data: {
                tenantId: req.tenant.id,
                disputeId: dispute.id,
                submittedBy: userAddress,
                role: role || determineUserRole(dispute, userAddress),
                evidenceType: uploadResult.metadata.mimeType.startsWith('image/')
                  ? 'image'
                  : 'file',
                content: uploadResult.ipfsCid,
                description: description || null,
                filename: uploadResult.originalname,
                mimeType: uploadResult.mimetype,
                fileSize: uploadResult.size,
                ipfsCid: uploadResult.ipfsCid,
                thumbnailCid: uploadResult.thumbnailCid,
                scanStatus: scanResult?.status || 'pending',
                scanResult: JSON.stringify(scanResult) || null,
              },
            }),
          context,
        );
      } catch (createError) {
        if (createError?.code === 'DEPENDENCY_TIMEOUT') {
          const { reconciled, persisted } = await reconcileInFlightOperation(
            'postEvidence.create',
            context,
            marker,
            () =>
              prisma.disputeEvidence.findFirst({
                where: {
                  tenantId: req.tenant.id,
                  disputeId: dispute.id,
                  ipfsCid: uploadResult.ipfsCid,
                },
              }),
          );
          if (reconciled && persisted) {
            evidenceRecords.push(persisted);
            continue;
          }
        }
        throw createError;
      }

      evidenceRecords.push(evidenceRecord);
    }

    if (description && uploadResults.length === 0) {
      const marker = beginInFlightOperation('postEvidence.createText', context, {
        descriptionLength: description.length,
      });
      let textEvidence;
      try {
        textEvidence = await withDependencyTimeout(
          'prisma.disputeEvidence.create',
          () =>
            prisma.disputeEvidence.create({
              data: {
                tenantId: req.tenant.id,
                disputeId: dispute.id,
                submittedBy: userAddress,
                role: role || determineUserRole(dispute, userAddress),
                evidenceType: 'text',
                content: description,
                description: null,
              },
            }),
          context,
        );
      } catch (createError) {
        if (createError?.code === 'DEPENDENCY_TIMEOUT') {
          const { reconciled, persisted } = await reconcileInFlightOperation(
            'postEvidence.createText',
            context,
            marker,
            () =>
              prisma.disputeEvidence.findFirst({
                where: {
                  tenantId: req.tenant.id,
                  disputeId: dispute.id,
                  evidenceType: 'text',
                  content: description,
                },
              }),
          );
          if (reconciled && persisted) {
            textEvidence = persisted;
          }
        }
        if (!textEvidence) throw createError;
      }

      evidenceRecords.push(textEvidence);
    }

    const evidenceWithUrls = await Promise.all(
      evidenceRecords.map(async (evidence) => {
        const evidenceData = { ...evidence };
        if (evidence.ipfsCid) {
          evidenceData.fileUrl = await withDependencyTimeout(
            'ipfs.getFileUrl',
            () => ipfsService.getFileUrl(evidence.ipfsCid),
            context,
          );
        }
        if (evidence.thumbnailCid) {
          evidenceData.thumbnailUrl = await withDependencyTimeout(
            'ipfs.getFileUrl',
            () => ipfsService.getFileUrl(evidence.thumbnailCid),
            context,
          );
        }
        return evidenceData;
      }),
    );

    broadcastToDispute(dispute.id, {
      type: 'evidence_added',
      disputeId: dispute.id,
      evidence: evidenceWithUrls,
      submittedBy: userAddress,
      timestamp: new Date().toISOString(),
    });

    res.status(201).json({
      message: 'Evidence uploaded successfully',
      evidence: evidenceWithUrls,
      count: evidenceRecords.length,
    });
  } catch (error) {
    if (error?.code === 'DEPENDENCY_TIMEOUT') {
      logDependencyError('Error posting evidence (dependency timeout)', context, error);
      return res.status(503).json({
        error: 'Failed to post evidence',
        code: 'DEPENDENCY_TIMEOUT',
        retryable: true,
        context,
      });
    }
    logDependencyError('Error posting evidence', context, error);
    res.status(500).json({ error: 'Failed to post evidence' });
  }
};

const listEvidence = async (req, res) => {
  try {
    const { id } = req.params;
    const { page, limit, skip } = parsePagination(req.query);
    const { evidenceType, submittedBy } = req.query;

    const where = {
      tenantId: req.tenant.id,
      disputeId: parseInt(id),
    };

    if (evidenceType) where.evidenceType = evidenceType;
    if (submittedBy) where.submittedBy = submittedBy;

    const [evidence, total] = await Promise.all([
      prisma.disputeEvidence.findMany({
        where,
        orderBy: { submittedAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.disputeEvidence.count({ where }),
    ]);

    const evidenceWithUrls = await Promise.all(
      evidence.map(async (evidenceItem) => {
        const evidenceData = { ...evidenceItem };
        if (evidenceItem.ipfsCid) {
          evidenceData.fileUrl = await ipfsService.getFileUrl(evidenceItem.ipfsCid);
        }
        if (evidenceItem.thumbnailCid) {
          evidenceData.thumbnailUrl = await ipfsService.getFileUrl(evidenceItem.thumbnailCid);
        }
        return evidenceData;
      }),
    );

    const response = buildPaginatedResponse(evidenceWithUrls, {
      total,
      page,
      limit,
    });

    res.json(response);
  } catch (error) {
    console.error('Error listing evidence:', error);
    res.status(500).json({ error: 'Failed to list evidence' });
  }
};

const autoResolve = async (req, res) => {
  const dispute = req.dispute;
  const context = buildTrustFiContext(req, dispute);
  try {
    const marker = beginInFlightOperation('autoResolve.update', context);

    let resolution;
    try {
      resolution = await withDependencyTimeout(
        'prisma.dispute.update',
        () =>
          prisma.dispute.update({
            where: { id: dispute.id },
            data: {
              resolvedAt: new Date(),
              resolvedBy: 'system',
              resolutionType: 'AUTO',
              autoResolved: true,
              resolution: 'Automatically resolved based on evidence and contract terms',
            },
          }),
        context,
      );
    } catch (updateError) {
      if (updateError?.code === 'DEPENDENCY_TIMEOUT') {
        const { reconciled, persisted } = await reconcileInFlightOperation(
          'autoResolve.update',
          context,
          marker,
          () =>
            prisma.dispute.findFirst({
              where: {
                id: dispute.id,
                tenantId: req.tenant.id,
                resolvedAt: { not: null },
                resolutionType: 'AUTO',
              },
            }),
        );
        if (reconciled && persisted) {
          resolution = persisted;
        }
      }
      if (!resolution) throw updateError;
    }

    broadcastToDispute(dispute.id, {
      type: 'dispute_resolved',
      disputeId: dispute.id,
      resolution: resolution,
      timestamp: new Date().toISOString(),
    });

    res.json({
      message: 'Dispute auto-resolved successfully',
      resolution,
    });
  } catch (error) {
    if (error?.code === 'DEPENDENCY_TIMEOUT') {
      logDependencyError('Error auto-resolving dispute (dependency timeout)', context, error);
      return res.status(503).json({
        error: 'Failed to auto-resolve dispute',
        code: 'DEPENDENCY_TIMEOUT',
        retryable: true,
        context,
      });
    }
    logDependencyError('Error auto-resolving dispute', context, error);
    res.status(500).json({ error: 'Failed to auto-resolve dispute' });
  }
};

const getRecommendation = async (req, res) => {
  try {
    const dispute = req.dispute;

    const evidence = await prisma.disputeEvidence.findMany({
      where: {
        disputeId: dispute.id,
        tenantId: req.tenant.id,
      },
      orderBy: { submittedAt: 'desc' },
    });

    const recommendation = generateResolutionRecommendation(dispute, evidence);

    res.json({
      disputeId: dispute.id,
      recommendation,
      evidenceCount: evidence.length,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error getting recommendation:', error);
    res.status(500).json({ error: 'Failed to get recommendation' });
  }
};

const postAppeal = async (req, res) => {
  try {
    const { reason, submittedAt } = req.body;
    const userAddress = req.user?.walletAddress ?? req.userAddress;

    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ error: 'Appeal reason is required', code: 'REASON_REQUIRED' });
    }

    const disputeId = parseInt(req.params.id);
    let dispute = req.dispute;
    if (!dispute) {
      dispute = await prisma.dispute.findFirst({
        where: { id: disputeId, tenantId: req.tenant?.id },
        include: { escrow: true },
      });
    }

    if (!dispute) {
      return res.status(404).json({ error: 'Dispute not found', code: 'DISPUTE_NOT_FOUND' });
    }

    if (!dispute.resolvedAt) {
      return res.status(400).json({
        error: 'Can only appeal a resolved dispute',
        code: 'DISPUTE_NOT_RESOLVED',
      });
    }

    const appealContext = buildTrustFiContext(req, dispute);

    // Enforce appeal deadline window
    try {
      await withDependencyTimeout(
        'disputeResolution.validateAppealDeadline',
        () => validateAppealDeadline(dispute, submittedAt),
        appealContext,
      );
    } catch (deadlineError) {
      if (deadlineError?.code === 'DEPENDENCY_TIMEOUT') {
        logDependencyError('Appeal deadline check timed out', appealContext, deadlineError);
        return res.status(503).json({
          error: 'Failed to post appeal',
          code: 'DEPENDENCY_TIMEOUT',
          retryable: true,
          context: appealContext,
        });
      }
      return res.status(400).json({
        error: deadlineError.message,
        code: deadlineError.code || 'APPEAL_DEADLINE_EXPIRED',
        deadline: deadlineError.deadline ? deadlineError.deadline.toISOString() : undefined,
      });
    }

    // Check if participant has already appealed
    const existingAppeal = await withDependencyTimeout(
      'prisma.disputeAppeal.findFirst',
      () =>
        prisma.disputeAppeal.findFirst({
          where: {
            disputeId: dispute.id,
            appealedBy: userAddress,
          },
        }),
      appealContext,
    );
    if (existingAppeal) {
      return res.status(400).json({
        error: 'You have already submitted an appeal for this dispute',
        code: 'APPEAL_ALREADY_EXISTS',
      });
    }

    const marker = beginInFlightOperation('postAppeal.create', appealContext, {
      appealedBy: userAddress,
    });

    let appeal;
    try {
      appeal = await withDependencyTimeout(
        'prisma.disputeAppeal.create',
        () =>
          prisma.disputeAppeal.create({
            data: {
              tenantId: req.tenant?.id || dispute.tenantId,
              disputeId: dispute.id,
              appealedBy: userAddress,
              reason: reason.trim(),
            },
          }),
        appealContext,
      );
    } catch (createError) {
      if (createError?.code === 'DEPENDENCY_TIMEOUT') {
        const { reconciled, persisted } = await reconcileInFlightOperation(
          'postAppeal.create',
          appealContext,
          marker,
          () =>
            prisma.disputeAppeal.findFirst({
              where: {
                disputeId: dispute.id,
                appealedBy: userAddress,
                reason: reason.trim(),
              },
            }),
        );
        if (reconciled && persisted) {
          appeal = persisted;
        }
      }
      if (!appeal) throw createError;
    }

    broadcastToDispute(dispute.id, {
      type: 'appeal_filed',
      disputeId: dispute.id,
      appealId: appeal.id,
      appealedBy: userAddress,
      timestamp: new Date().toISOString(),
    });

    res.status(201).json({
      message: 'Appeal filed successfully',
      appeal,
    });
  } catch (error) {
    if (error.code === 'APPEAL_DEADLINE_EXPIRED') {
      return res.status(400).json({
        error: error.message,
        code: error.code,
        deadline: error.deadline ? error.deadline.toISOString() : undefined,
      });
    }
    if (error?.code === 'DEPENDENCY_TIMEOUT') {
      const appealContext = buildTrustFiContext(req, req.dispute);
      logDependencyError('Error posting appeal (dependency timeout)', appealContext, error);
      return res.status(503).json({
        error: 'Failed to post appeal',
        code: 'DEPENDENCY_TIMEOUT',
        retryable: true,
        context: appealContext,
      });
    }
    console.error('Error posting appeal:', error);
    res.status(500).json({ error: 'Failed to post appeal' });
  }
};

const patchAppeal = async (req, res) => {
  try {
    const { appealId } = req.params;
    const { status, reviewNotes } = req.body;
    const userAddress = req.user?.walletAddress ?? req.userAddress;

    const appeal = await prisma.disputeAppeal.findFirst({
      where: {
        id: parseInt(appealId),
        tenantId: req.tenant.id,
      },
    });

    if (!appeal) {
      return res.status(404).json({ error: 'Appeal not found' });
    }

    const context = buildTrustFiContext(req, null, null, { disputeId: appeal.disputeId });
    const marker = beginInFlightOperation('patchAppeal.update', context, {
      appealId: appeal.id,
      status,
    });

    let updatedAppeal;
    try {
      updatedAppeal = await withDependencyTimeout(
        'prisma.disputeAppeal.update',
        () =>
          prisma.disputeAppeal.update({
            where: { id: appeal.id },
            data: {
              status,
              reviewNotes,
              reviewedBy: userAddress,
              resolvedAt: status === 'approved' || status === 'rejected' ? new Date() : null,
            },
          }),
        context,
      );
    } catch (updateError) {
      if (updateError?.code === 'DEPENDENCY_TIMEOUT') {
        const { reconciled, persisted } = await reconcileInFlightOperation(
          'patchAppeal.update',
          context,
          marker,
          () =>
            prisma.disputeAppeal.findFirst({
              where: {
                id: appeal.id,
                tenantId: req.tenant.id,
                status,
              },
            }),
        );
        if (reconciled && persisted) {
          updatedAppeal = persisted;
        }
      }
      if (!updatedAppeal) throw updateError;
    }

    res.json({
      message: 'Appeal updated successfully',
      appeal: updatedAppeal,
    });
  } catch (error) {
    if (error?.code === 'DEPENDENCY_TIMEOUT') {
      const context = buildTrustFiContext(req, null, null, { disputeId: req.params?.appealId });
      logDependencyError('Error updating appeal (dependency timeout)', context, error);
      return res.status(503).json({
        error: 'Failed to update appeal',
        code: 'DEPENDENCY_TIMEOUT',
        retryable: true,
        context,
      });
    }
    console.error('Error updating appeal:', error);
    res.status(500).json({ error: 'Failed to update appeal' });
  }
};

const getResolutionHistory = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query);

    const [disputes, total] = await Promise.all([
      prisma.dispute.findMany({
        where: {
          tenantId: req.tenant.id,
          resolvedAt: { not: null },
        },
        include: {
          escrow: {
            select: {
              clientAddress: true,
              freelancerAddress: true,
              totalAmount: true,
            },
          },
        },
        orderBy: { resolvedAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.dispute.count({
        where: {
          tenantId: req.tenant.id,
          resolvedAt: { not: null },
        },
      }),
    ]);

    const response = buildPaginatedResponse({
      items: disputes,
      total,
      page,
      limit,
      request: req,
    });

    res.json(response);
  } catch (error) {
    console.error('Error getting resolution history:', error);
    res.status(500).json({ error: 'Failed to get resolution history' });
  }
};

/**
 * POST /api/disputes/verify-evidence
 * Body: multipart/form-data with files[] + evidenceIds[]
 *
 * Re-uploads files and verifies their SHA-256 hashes against stored values.
 * Also recomputes the Merkle root and compares against the stored root.
 */
const verifyEvidence = async (req, res) => {
  try {
    const { evidenceIds } = req.body;
    const files = req.files ?? [];

    if (!evidenceIds || !files.length) {
      return res.status(400).json({ error: 'evidenceIds and files are required' });
    }

    const ids = (Array.isArray(evidenceIds) ? evidenceIds : [evidenceIds]).map(Number);

    const context = buildTrustFiContext(req, req.dispute, null, {
      disputeId: req.dispute?.id ?? req.params?.id ?? null,
    });

    const records = await withDependencyTimeout(
      'prisma.disputeEvidence.findMany',
      () =>
        prisma.disputeEvidence.findMany({
          where: { id: { in: ids } },
          select: { id: true, fileHash: true, merkleRoot: true, filename: true },
        }),
      context,
    );

    if (records.length !== files.length) {
      return res.status(400).json({ error: 'File count must match evidenceIds count' });
    }

    const fileResults = files.map((file, i) => {
      const record = records[i];
      if (!record?.fileHash) return { id: record?.id, valid: false, reason: 'No stored hash' };
      const { hex } = hashFile(file.buffer);
      return { id: record.id, filename: file.originalname, valid: hex === record.fileHash };
    });

    const storedHashes = records.map((r) => r.fileHash).filter(Boolean);
    const recomputedRoot = merkleRoot(storedHashes);
    const storedRoot = records[0]?.merkleRoot ?? null;
    const rootMatch = storedRoot ? recomputedRoot === storedRoot : null;

    return res.json({
      allValid: fileResults.every((r) => r.valid),
      fileResults,
      merkleRoot: recomputedRoot,
      storedMerkleRoot: storedRoot,
      rootMatch,
    });
  } catch (err) {
    if (err?.code === 'DEPENDENCY_TIMEOUT') {
      const context = buildTrustFiContext(req, req.dispute, null, {
        disputeId: req.dispute?.id ?? req.params?.id ?? null,
      });
      logDependencyError('Error verifying evidence (dependency timeout)', context, err);
      return res.status(503).json({
        error: err.message,
        code: 'DEPENDENCY_TIMEOUT',
        retryable: true,
        context,
      });
    }
    return res.status(500).json({ error: err.message });
  }
};

function determineUserRole(dispute, userAddress) {
  if (dispute.raisedByAddress === userAddress) {
    return dispute.escrow.clientAddress === userAddress ? 'client' : 'freelancer';
  }
  if (dispute.escrow.clientAddress === userAddress) return 'client';
  if (dispute.escrow.freelancerAddress === userAddress) return 'freelancer';
  return 'arbiter';
}

function generateResolutionRecommendation(dispute, evidence) {
  const clientEvidence = evidence.filter((e) => e.role === 'client').length;
  const freelancerEvidence = evidence.filter((e) => e.role === 'freelancer').length;
  const fileEvidence = evidence.filter(
    (e) => e.evidenceType === 'file' || e.evidenceType === 'image',
  ).length;

  let recommendation = {
    suggestedOutcome: 'manual_review',
    confidence: 0.5,
    reasoning: [],
  };

  if (fileEvidence > 0) {
    recommendation.confidence += 0.2;
    recommendation.reasoning.push('Documentary evidence provided');
  }

  if (clientEvidence > freelancerEvidence + 2) {
    recommendation.suggestedOutcome = 'favor_client';
    recommendation.confidence += 0.1;
    recommendation.reasoning.push('Client provided significantly more evidence');
  } else if (freelancerEvidence > clientEvidence + 2) {
    recommendation.suggestedOutcome = 'favor_freelancer';
    recommendation.confidence += 0.1;
    recommendation.reasoning.push('Freelancer provided significantly more evidence');
  }

  recommendation.confidence = Math.min(recommendation.confidence, 0.9);

  return recommendation;
}

export {
  buildTrustFiContext,
  withDependencyTimeout,
  reconcileInFlightOperation,
  DependencyTimeoutError,
  InvalidInputError,
  isRetryableDependencyError,
  DEPENDENCY_TIMEOUT_MS,
  DEPENDENCY_MAX_RETRIES,
};

export default {
  listDisputes,
  getDispute,
  postEvidence,
  listEvidence,
  autoResolve,
  getRecommendation,
  postAppeal,
  patchAppeal,
  getResolutionHistory,
  uploadEvidence,
  verifyEvidence,
};
