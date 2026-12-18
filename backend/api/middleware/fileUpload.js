import multer from 'multer';
import prisma from '../../lib/prisma.js';
import ipfsService from '../../services/ipfsService.js';
import { broadcastToDispute } from '../websocket/handlers.js';
import virusScanMiddleware from '../../middleware/virusScanner.js';

const MAX_FILE_SIZE = parseInt(process.env.MAX_FILE_SIZE || String(10 * 1024 * 1024), 10);
const MAX_FILES = parseInt(process.env.MAX_FILES || '5', 10);
const MAX_UPLOAD_PAGE_SIZE = 100;
const IPFS_UPLOAD_TIMEOUT_MS = 65_000;

const storage = multer.memoryStorage();

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'application/zip',
]);

const fileFilter = (_req, file, cb) => {
  if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
    return cb(
      Object.assign(new Error(`File type ${file.mimetype} is not allowed`), {
        code: 'LIMIT_FILE_TYPE',
      }),
      false,
    );
  }
  cb(null, true);
};

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
  fileFilter,
});

function getUploadContext(req) {
  const headers = req.headers ?? {};
  return {
    asset:
      req.reconciliationContext?.asset ??
      req.asset?.id ??
      req.asset ??
      req.body?.assetId ??
      req.body?.asset ??
      headers['x-trustfi-asset'] ??
      req.dispute?.escrow?.tokenAddress ??
      null,
    fee:
      req.reconciliationContext?.fee ??
      req.fee?.id ??
      req.fee ??
      req.body?.feeId ??
      req.body?.fee ??
      headers['x-trustfi-fee'] ??
      null,
    tenant: req.tenant?.id ?? req.user?.tenantId ?? null,
    settlement:
      req.reconciliationContext?.settlement ??
      req.settlement?.id ??
      req.settlementId ??
      req.dispute?.settlementId ??
      req.body?.settlementId ??
      headers['x-trustfi-settlement'] ??
      null,
  };
}

function parseUploadPagination(req, res, next) {
  const query = req.query ?? {};
  const context = getUploadContext(req);
  const explicit = query.page !== undefined || query.limit !== undefined;
  const defaultLimit = explicit
    ? Math.min(MAX_FILES, MAX_UPLOAD_PAGE_SIZE)
    : MAX_FILES;
  const parsePositiveInteger = (value, fallback, name) => {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
      throw new Error(`Invalid pagination ${name}: must be a positive integer.`);
    }

    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`Invalid pagination ${name}: must be a positive integer.`);
    }
    return parsed;
  };

  let page;
  let limit;
  try {
    page = parsePositiveInteger(query.page, 1, 'page');
    limit = parsePositiveInteger(query.limit, defaultLimit, 'limit');
  } catch (error) {
    console.error('[fileUpload] invalid upload pagination', { ...context, message: error.message });
    return res.status(400).json({
      error: 'Invalid pagination parameters',
      message: error.message,
      context,
    });
  }

  if (explicit && limit > MAX_UPLOAD_PAGE_SIZE) {
    const message = `Invalid pagination limit: must be between 1 and ${MAX_UPLOAD_PAGE_SIZE}.`;
    console.error('[fileUpload] upload pagination limit out of range', {
      ...context,
      limit,
      maxLimit: MAX_UPLOAD_PAGE_SIZE,
    });
    return res.status(400).json({ error: 'Invalid pagination parameters', message, context });
  }

  const files = req.files ?? [];
  const total = files.length;
  const totalPages = Math.ceil(total / limit);
  if (page > Math.max(totalPages, 1)) {
    const message = `Invalid pagination page: must be between 1 and ${Math.max(totalPages, 1)}.`;
    console.error('[fileUpload] upload pagination page out of range', {
      ...context,
      page,
      total,
      limit,
    });
    return res.status(400).json({ error: 'Invalid pagination parameters', message, context });
  }

  const offset = (page - 1) * limit;
  req.uploadPagination = {
    page,
    limit,
    total,
    totalPages,
    offset,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
    explicit,
  };
  req.files = files.slice(offset, offset + limit);
  return next();
}

function pinFileWithTimeout(file, buffer, authorizedAddresses) {
  let timer;
  return Promise.race([
    ipfsService.pinFile(buffer, file.mimetype, file.originalname, authorizedAddresses),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`IPFS upload timed out after ${IPFS_UPLOAD_TIMEOUT_MS}ms`);
        error.code = 'IPFS_UPLOAD_TIMEOUT';
        reject(error);
      }, IPFS_UPLOAD_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Express error handler for multer errors.
 * Must be used as the last middleware in the upload chain.
 * All errors are returned in the standard { error: { code, message } } envelope.
 */
export function handleUploadError(err, _req, res, next) {
  if (!err) return next();
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error: {
        code: 'FILE_TOO_LARGE',
        message: `File size exceeds the ${MAX_FILE_SIZE / (1024 * 1024)} MB limit.`,
      },
    });
  }
  if (err.code === 'LIMIT_FILE_COUNT') {
    return res.status(400).json({
      error: {
        code: 'TOO_MANY_FILES',
        message: `Too many files attached. Maximum allowed is ${MAX_FILES}.`,
      },
    });
  }
  if (err.code === 'LIMIT_FILE_TYPE') {
    return res.status(415).json({
      error: {
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: err.message,
        allowedTypes: [...ALLOWED_MIME_TYPES],
      },
    });
  }
  next(err);
}

const ipfsUploadMiddleware = async (req, res, next) => {
  if (!req.files || req.files.length === 0) return next();

  const disputeId = req.dispute?.id;
  const context = getUploadContext(req);
  const pagination = req.uploadPagination;
  const authorizedAddresses = [
    req.userAddress,
    req.dispute?.raisedByAddress,
    req.dispute?.escrow?.clientAddress,
    req.dispute?.escrow?.freelancerAddress,
    req.dispute?.escrow?.arbiterAddress,
  ].filter(Boolean);
  const completedFiles = [];
  const pinnedFiles = [];

  try {
    for (let index = 0; index < req.files.length; index += 1) {
      const file = req.files[index];
      if (disputeId) {
        broadcastToDispute(disputeId, {
          type: 'upload_progress',
          filename: file.originalname,
          index: (pagination?.offset ?? 0) + index,
          total: pagination?.total ?? req.files.length,
        });
      }

      const ipfsResult = await pinFileWithTimeout(file, file.buffer, authorizedAddresses);
      const pinnedFile = {
        originalname: file.originalname,
        ipfsCid: ipfsResult.cid,
        thumbnailCid: null,
      };
      pinnedFiles.push(pinnedFile);

      if (ipfsService.isImage(file.mimetype)) {
        const thumbnailBuffer = await ipfsService.generateThumbnail(file.buffer, file.mimetype);
        if (thumbnailBuffer) {
          const thumbResult = await pinFileWithTimeout(file, thumbnailBuffer, authorizedAddresses);
          pinnedFile.thumbnailCid = thumbResult.cid;
        }
      }

      const metadata = await ipfsService.getFileMetadata(
        file.buffer,
        file.originalname,
        file.mimetype,
      );

      completedFiles.push({
        fieldname: file.fieldname,
        originalname: file.originalname,
        mimetype: file.mimetype,
        size: file.size,
        ipfsCid: ipfsResult.cid,
        thumbnailCid: pinnedFile.thumbnailCid,
        metadata,
      });
    }

    req.ipfsUploadResults = completedFiles;
    next();
  } catch (error) {
    console.error('[fileUpload] IPFS upload error', {
      ...context,
      page: pagination?.page ?? 1,
      limit: pagination?.limit ?? MAX_FILES,
      attempt: 1,
      maxAttempts: 1,
      timeoutMs: IPFS_UPLOAD_TIMEOUT_MS,
      reconciliationStatus: 'pending_reconciliation',
      error: error.message,
      code: error.code ?? 'IPFS_UPLOAD_FAILED',
      completedFiles: completedFiles.length,
      pinnedFiles,
    });
    res.status(500).json({
      error: 'IPFS upload failed',
      message: 'Unable to upload files to IPFS',
      code: error.code ?? 'IPFS_UPLOAD_FAILED',
      reconciliationStatus: 'pending_reconciliation',
      retryPolicy: {
        attempts: 1,
        maxAttempts: 1,
        timeoutMs: IPFS_UPLOAD_TIMEOUT_MS,
      },
      context,
      pagination: pagination
        ? {
            page: pagination.page,
            limit: pagination.limit,
            total: pagination.total,
            totalPages: pagination.totalPages,
            hasNextPage: pagination.hasNextPage,
            hasPreviousPage: pagination.hasPreviousPage,
          }
        : undefined,
      completedFiles: pinnedFiles,
    });
  }
};

const validateDisputeAccess = async (req, res, next) => {
  const { id } = req.params;
  const userId = req.user?.userId;

  if (!userId) return res.status(401).json({ error: 'User not authenticated' });

  try {
    // Resolve wallet address from DB — JWT payload only carries userId
    const userProfile = await prisma.userProfile.findFirst({
      where: { userId },
      select: { walletAddress: true },
    });
    const userAddress = userProfile?.walletAddress ?? null;

    const dispute = await prisma.dispute.findFirst({
      where: { id: parseInt(id), tenantId: req.tenant.id },
      include: { escrow: true },
    });

    if (!dispute) return res.status(404).json({ error: 'Dispute not found' });

    const isParticipant =
      userAddress &&
      (dispute.raisedByAddress === userAddress ||
        dispute.escrow.clientAddress === userAddress ||
        dispute.escrow.freelancerAddress === userAddress);
    const isAdmin = req.user?.role === 'admin' || req.user?.role === 'arbiter';

    if (!isParticipant && !isAdmin) return res.status(403).json({ error: 'Access denied' });

    req.dispute = dispute;
    req.userAddress = userAddress;
    next();
  } catch (error) {
    console.error('Dispute access validation error:', error);
    res.status(500).json({ error: 'Validation failed' });
  }
};

export const uploadEvidence = [
  upload.array('files', MAX_FILES),
  handleUploadError,
  parseUploadPagination,
  validateDisputeAccess,
  virusScanMiddleware,
  ipfsUploadMiddleware,
];

export const uploadSingleFile = upload.single('file');
export const uploadMultipleFiles = upload.array('files', MAX_FILES);
