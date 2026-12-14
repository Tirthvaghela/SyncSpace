import { Router } from 'express';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';
import { getPreferences, listNotifications, markAllRead, savePreferences, setNotificationRead } from '../services/notificationService.js';
import { HttpError } from '../utils/httpError.js';
import { readPreferences } from '../validators/notification.js';

const send = (res, data) => res.json({ success: true, message: 'OK', data });

// The body of PATCH /api/notifications/:id: exactly `{ read }`, a boolean (the frontend's
// setRead always sends one).
function readFlag(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Check the form and try again.');
  const unknown = Object.keys(body).find((key) => key !== 'read');
  if (unknown !== undefined) throw new HttpError(400, `Unsupported field: ${unknown.slice(0, 40)}.`);
  if (typeof body.read !== 'boolean') throw new HttpError(400, 'The read value is not valid.');
  return body.read;
}

// Mounted at /api/notifications: reading them, marking them read or unread, and the signed-in
// person's notification preferences.
const router = Router();
router.get('/', requireAuth, async (req, res) => send(res, await listNotifications(req.user)));
// The person's own preferences; the target is always the signed-in account, never the request.
router.get('/preferences', requireAuth, async (req, res) => send(res, await getPreferences(req.user)));
router.put('/preferences', requireAuth, requireVerified, async (req, res) => send(res, await savePreferences(req.user, readPreferences(req.body))));
// Registered before '/:id' so "read-all" is never taken for an id.
router.post('/read-all', requireAuth, requireVerified, async (req, res) => send(res, await markAllRead(req.user)));
router.patch('/:id', requireAuth, requireVerified, async (req, res) => send(res, await setNotificationRead(req.user, req.params.id, readFlag(req.body))));

export default router;
