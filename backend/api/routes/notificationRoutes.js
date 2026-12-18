import express from 'express';
import emailService, { verifyUnsubscribeToken } from '../../services/emailService.js';
import adminAuth from '../middleware/adminAuth.js';

const router = express.Router();

const STATUS_CODES = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
};

/**
 * Standard error envelope `{ error: { code, message } }` for every JSON error response on
 * this router. Handlers and `adminAuth` reply with `{ error: '<message>'[, code] }`; those
 * bodies are rewritten before sending. HTML responses (GET /unsubscribe) are unaffected.
 */
router.use((_req, res, next) => {
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 && typeof body?.error === 'string') {
      const code = body.code || STATUS_CODES[res.statusCode] || 'ERROR';
      return json({ error: { code, message: body.error } });
    }
    return json(body);
  };
  next();
});

function getBaseUrl() {
  return process.env.EMAIL_BASE_URL || 'http://localhost:4000';
}

function getDashboardUrl(eventType, data) {
  if (data.dashboardUrl) return data.dashboardUrl;
  if (eventType === 'dispute.raised') {
    return `${getBaseUrl()}/disputes/${data.escrowId}`;
  }
  return `${getBaseUrl()}/escrows/${data.escrowId}`;
}

async function enqueueNotification(eventType, data) {
  const payload = {
    ...data,
    dashboardUrl: getDashboardUrl(eventType, data),
  };

  switch (eventType) {
    case 'escrow.status_changed':
      return emailService.notifyEscrowStatusChange(payload);
    case 'milestone.completed':
      return emailService.notifyMilestoneCompleted(payload);
    case 'dispute.raised':
      return emailService.notifyDisputeRaised(payload);
    default:
      throw new Error('Unsupported notification event type');
  }
}

router.post('/events', adminAuth, async (req, res) => {
  try {
    const { eventType, data } = req.body || {};
    if (!eventType || !data || !Array.isArray(data.recipients) || data.recipients.length === 0) {
      return res.status(400).json({ error: 'eventType and data.recipients are required' });
    }

    const result = await enqueueNotification(eventType, data);
    return res.status(202).json(result);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

router.get('/unsubscribe', async (req, res) => {
  try {
    const { email, token, reason } = req.query;
    if (!email || !token) {
      return res.status(400).send('<h1>Missing email or token</h1>');
    }

    try {
      verifyUnsubscribeToken(String(email).trim().toLowerCase(), token);
    } catch (e) {
      return res.status(400).send(`<h1>${e.message}</h1>`);
    }
    await emailService.unsubscribe(email, token, reason);
    return res
      .status(200)
      .send('<h1>You have been unsubscribed from escrow notification emails.</h1>');
  } catch (error) {
    return res.status(400).send(`<h1>${error.message}</h1>`);
  }
});

router.post('/unsubscribe', async (req, res) => {
  try {
    const { email, token, reason } = req.body || {};
    if (!email || !token) {
      return res.status(400).json({ error: 'email and token are required' });
    }

    try {
      verifyUnsubscribeToken(String(email).trim().toLowerCase(), token);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    const preference = await emailService.unsubscribe(email, token, reason);
    return res.json({ email: preference.email, unsubscribedAt: preference.unsubscribedAt });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

router.post('/subscribe', async (req, res) => {
  try {
    const { email, token } = req.body || {};
    if (!email || !token) {
      return res.status(400).json({ error: 'email and token are required' });
    }

    const existingPreference = await emailService.getPreference(email);
    if (existingPreference.unsubscribeToken !== token) {
      return res.status(403).json({ error: 'Invalid resubscribe token' });
    }

    const updatedPreference = await emailService.resubscribe(email);
    return res.json({
      email: updatedPreference.email,
      unsubscribedAt: updatedPreference.unsubscribedAt,
    });
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
});

router.get('/queue', adminAuth, async (_req, res) => {
  try {
    const snapshot = await emailService.getQueueSnapshot();
    res.json(snapshot);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

export default router;
