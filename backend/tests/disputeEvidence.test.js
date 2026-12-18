import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const prismaMock = {
  dispute: { findFirst: jest.fn() },
  userProfile: { findFirst: jest.fn() },
  disputeEvidence: {
    create: jest.fn(),
    findMany: jest.fn(),
    count: jest.fn(),
  },
};

const ipfsServiceMock = {
  pinFile: jest.fn(),
  generateThumbnail: jest.fn(),
  getFileUrl: jest.fn(),
  isImage: jest.fn(),
  getFileMetadata: jest.fn(),
};

const virusScannerMock = {
  quickScan: jest.fn(),
};

const websocketMock = {
  broadcastToDispute: jest.fn(),
};

jest.unstable_mockModule('../lib/prisma.js', () => ({ default: prismaMock }));
jest.unstable_mockModule('../services/ipfsService.js', () => ({ default: ipfsServiceMock }));
jest.unstable_mockModule('../services/virusScanner.js', () => ({ default: virusScannerMock }));
jest.unstable_mockModule('../api/middleware/auth.js', () => ({
  default: (req, _res, next) => {
    req.user = { userId: 1, tenantId: 'test-tenant-id', type: 'access' };
    next();
  },
}));
jest.unstable_mockModule('../api/websocket/handlers.js', () => websocketMock);

const { default: disputeRoutes } = await import('../api/routes/disputeRoutes.js');
const { default: prisma } = await import('../lib/prisma.js');
const { default: ipfsService } = await import('../services/ipfsService.js');
const { default: virusScanner } = await import('../services/virusScanner.js');

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tenant = { id: 'test-tenant-id' };
    next();
  });
  app.use('/api/disputes', disputeRoutes);
  return app;
}

describe('Dispute Evidence Upload', () => {
  let app;
  let testDispute;
  let testUser;
  const authToken = 'Bearer test-token';
  const validFileBuffer = Buffer.from('test file content');

  beforeEach(() => {
    app = buildApp();
    jest.clearAllMocks();

    testUser = {
      userId: 1,
      walletAddress: 'GTEST123456789012345678901234567890123456789012345678',
    };

    testDispute = {
      id: 1,
      tenantId: 'test-tenant-id',
      escrowId: 12345n,
      raisedByAddress: testUser.walletAddress,
      escrow: {
        clientAddress: testUser.walletAddress,
        freelancerAddress: 'GFREELANCER1234567890123456789012345678901234567890123',
        tokenAddress: 'USDC-issuer',
        totalAmount: '1000',
        status: 'Disputed',
      },
    };

    prisma.dispute.findFirst.mockResolvedValue(testDispute);
    prisma.userProfile.findFirst.mockResolvedValue({ walletAddress: testUser.walletAddress });
    prisma.disputeEvidence.create.mockImplementation(({ data }) => ({
      id: Math.floor(Math.random() * 1000),
      ...data,
      submittedAt: new Date(),
    }));
    prisma.disputeEvidence.findMany.mockResolvedValue([]);
    prisma.disputeEvidence.count.mockResolvedValue(0);

    ipfsService.pinFile.mockResolvedValue({ cid: 'QmTest123456789', size: validFileBuffer.length });
    ipfsService.generateThumbnail.mockResolvedValue(Buffer.from('thumbnail-data'));
    ipfsService.getFileUrl.mockImplementation(async (cid) => `https://ipfs.io/ipfs/${cid}`);
    ipfsService.isImage.mockReturnValue(false);
    ipfsService.getFileMetadata.mockResolvedValue({
      filename: 'test.txt',
      mimeType: 'text/plain',
      fileSize: validFileBuffer.length,
    });

    virusScanner.quickScan.mockResolvedValue({
      isInfected: false,
      status: 'clean',
      reason: 'No threats detected',
    });
  });

  describe('POST /api/disputes/:id/evidence', () => {
    it('uploads file evidence successfully', async () => {
      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .attach('files', validFileBuffer, 'test.txt')
        .field('description', 'Test evidence description');

      expect(response.status).toBe(201);
      expect(response.body.message).toBe('Evidence uploaded successfully');
      expect(response.body.evidence).toHaveLength(1);
      expect(response.body.count).toBe(1);
      expect(ipfsService.pinFile).toHaveBeenCalled();
      expect(virusScanner.quickScan).toHaveBeenCalled();
      expect(prisma.disputeEvidence.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            disputeId: 1,
            filename: 'test.txt',
            ipfsCid: 'QmTest123456789',
            scanStatus: 'clean',
          }),
        }),
      );
    });

    it('uploads image evidence with thumbnail', async () => {
      ipfsService.isImage.mockReturnValue(true);
      ipfsService.pinFile
        .mockResolvedValueOnce({ cid: 'QmImage123', size: 100 })
        .mockResolvedValueOnce({ cid: 'QmThumb456', size: 50 });

      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .attach('files', validFileBuffer, 'test.jpg');

      expect(response.status).toBe(201);
      expect(response.body.evidence[0].thumbnailCid).toBe('QmThumb456');
      expect(ipfsService.generateThumbnail).toHaveBeenCalled();
    });

    it('accepts text-only evidence', async () => {
      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .field('description', 'Text-only evidence submission');

      expect(response.status).toBe(201);
      expect(response.body.evidence[0].evidenceType).toBe('text');
    });

    it('returns 413 for files larger than 10MB', async () => {
      const largeBuffer = Buffer.alloc(11 * 1024 * 1024);

      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .attach('files', largeBuffer, 'large.txt');

      expect(response.status).toBe(413);
      expect(response.body.error).toMatch(/File size/);
    });

    it('returns 400 for more than 5 files', async () => {
      const req = request(app).post('/api/disputes/1/evidence').set('Authorization', authToken);

      for (let i = 1; i <= 6; i += 1) {
        req.attach('files', validFileBuffer, `test${i}.txt`);
      }

      const response = await req;
      expect(response.status).toBe(400);
      expect(response.body.error).toMatch(/Too many files/);
    });

    it('uploads only the requested page and returns its pagination metadata', async () => {
      const response = await request(app)
        .post('/api/disputes/1/evidence?page=2&limit=1')
        .set('Authorization', authToken)
        .attach('files', validFileBuffer, 'first.txt')
        .attach('files', validFileBuffer, 'second.txt');

      expect(response.status).toBe(201);
      expect(response.body.evidence).toHaveLength(1);
      expect(response.body.evidence[0].filename).toBe('second.txt');
      expect(response.body.pagination).toEqual({
        page: 2,
        limit: 1,
        total: 2,
        totalPages: 2,
        hasNextPage: false,
        hasPreviousPage: true,
      });
      expect(ipfsService.pinFile).toHaveBeenCalledTimes(1);
    });

    it('rejects pagination above the upper bound before scanning or pinning', async () => {
      const response = await request(app)
        .post('/api/disputes/1/evidence?limit=101')
        .set('Authorization', authToken)
        .set('x-trustfi-asset', 'asset-1')
        .set('x-trustfi-fee', 'fee-2')
        .set('x-trustfi-settlement', 'settlement-3')
        .attach('files', validFileBuffer, 'test.txt');

      expect(response.status).toBe(400);
      expect(response.body.context).toEqual({
        asset: 'asset-1',
        fee: 'fee-2',
        tenant: 'test-tenant-id',
        settlement: 'settlement-3',
      });
      expect(virusScanner.quickScan).not.toHaveBeenCalled();
      expect(ipfsService.pinFile).not.toHaveBeenCalled();
    });

    it('rejects infected files', async () => {
      virusScanner.quickScan.mockResolvedValue({
        isInfected: true,
        status: 'infected',
        viruses: ['EICAR-Test-File'],
        reason: 'Malicious content detected',
      });

      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .attach('files', validFileBuffer, 'infected.txt');

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('Virus detected');
      expect(response.body.infectedFiles).toHaveLength(1);
    });

    it('rejects non-participants', async () => {
      prisma.userProfile.findFirst.mockResolvedValue({
        walletAddress: 'GOTHER123456789012345678901234567890123456789012345678',
      });

      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .attach('files', validFileBuffer, 'test.txt');

      expect(response.status).toBe(403);
      expect(response.body.error).toBe('Access denied');
    });

    it('handles IPFS upload failures gracefully', async () => {
      ipfsService.pinFile.mockRejectedValue(new Error('IPFS gateway unavailable'));

      const response = await request(app)
        .post('/api/disputes/1/evidence')
        .set('Authorization', authToken)
        .set('x-trustfi-fee', 'fee-2')
        .set('x-trustfi-settlement', 'settlement-3')
        .attach('files', validFileBuffer, 'test.txt');

      expect(response.status).toBe(500);
      expect(response.body.error).toBe('IPFS upload failed');
      expect(response.body.reconciliationStatus).toBe('pending_reconciliation');
      expect(response.body.context).toEqual({
        asset: 'USDC-issuer',
        fee: 'fee-2',
        tenant: 'test-tenant-id',
        settlement: 'settlement-3',
      });
      expect(ipfsService.pinFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /api/disputes/:id/evidence', () => {
    beforeEach(() => {
      prisma.disputeEvidence.findMany.mockResolvedValue([
        {
          id: 1,
          disputeId: 1,
          evidenceType: 'file',
          ipfsCid: 'QmTest123',
          thumbnailCid: null,
          filename: 'test.txt',
          submittedBy: testUser.walletAddress,
          submittedAt: new Date(),
        },
        {
          id: 2,
          disputeId: 1,
          evidenceType: 'image',
          ipfsCid: 'QmImage456',
          thumbnailCid: 'QmThumb789',
          filename: 'test.jpg',
          submittedBy: testUser.walletAddress,
          submittedAt: new Date(),
        },
      ]);
      prisma.disputeEvidence.count.mockResolvedValue(2);
    });

    it('lists evidence with IPFS URLs', async () => {
      const response = await request(app)
        .get('/api/disputes/1/evidence')
        .set('Authorization', authToken);

      expect(response.status).toBe(200);
      expect(response.body.data).toHaveLength(2);
      expect(response.body.data[1].thumbnailUrl).toBe('https://ipfs.io/ipfs/QmThumb789');
    });

    it('filters by evidence type', async () => {
      await request(app)
        .get('/api/disputes/1/evidence?evidenceType=image')
        .set('Authorization', authToken);

      expect(prisma.disputeEvidence.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ evidenceType: 'image' }),
        }),
      );
    });
  });
});
