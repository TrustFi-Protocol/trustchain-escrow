/**
 * Incident Routes — all protected by adminAuth
 */

import express from 'express';
import adminAuth from '../middleware/adminAuth.js';
import incidentController from '../controllers/incidentController.js';

const router = express.Router();
router.use(adminAuth);

/** GET  /api/incidents           — list all incidents */
router.get('/', incidentController.listIncidents);

/** GET  /api/incidents/oncall    — current on-call engineer */
router.get('/oncall', incidentController.getOnCall);

/** POST /api/incidents           — create a new incident */
router.post('/', incidentController.createIncident);

/** GET  /api/incidents/:id       — get incident detail */
router.get('/:id', incidentController.getIncident);

/** PATCH /api/incidents/:id/status — transition status */
router.patch('/:id/status', incidentController.updateStatus);

/** POST /api/incidents/:id/post-mortem — attach post-mortem */
router.post('/:id/post-mortem', incidentController.attachPostMortem);

function validateEscrowLinks(req, res, next) {
  const { escrowIds, asset, fee, settlementId } = req.body ?? {};
  res.once('finish', () => {
    if (res.statusCode < 400) return;
    req.log?.warn({
      incidentId: req.params.id,
      tenantId: req.tenant?.id,
      asset: typeof asset === 'string' ? asset : null,
      fee: ['number', 'string'].includes(typeof fee) ? fee : null,
      settlementId: typeof settlementId === 'string' ? settlementId : null,
      status: res.statusCode,
    }, 'Incident escrow link failed');
  });

  if (escrowIds == null || escrowIds === '') {
    return res.status(400).json({ error: 'escrowIds is required' });
  }
  const ids = Array.isArray(escrowIds) ? escrowIds : [escrowIds];
  if (!ids.length || ids.some((id) => typeof id !== 'string' || !id.trim())) {
    return res.status(400).json({ error: 'Expected non-empty escrow ID strings' });
  }
  return next();
}

/** POST /api/incidents/:id/link-escrows — link affected escrows to incident */
router.post('/:id/link-escrows', validateEscrowLinks, incidentController.linkEscrows);
router.post('/:id/escrows', validateEscrowLinks, incidentController.linkEscrows);

export default router;
