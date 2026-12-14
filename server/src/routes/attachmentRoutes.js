import { Router } from 'express';
import { deleteAttachmentRoute, getAttachmentUrl, postConfirm } from '../controllers/attachmentController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/attachments. A card's list and new uploads are under /api/cards/:id/attachments
// (cardRoutes.js). Reads need a session; writes a verified account.
const router = Router();

router.post('/:id/confirm', requireAuth, requireVerified, postConfirm);
router.get('/:id/url', requireAuth, getAttachmentUrl);
router.delete('/:id', requireAuth, requireVerified, deleteAttachmentRoute);

export default router;
