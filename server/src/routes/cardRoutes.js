import { Router } from 'express';
import { getCardAttachments, postUpload } from '../controllers/attachmentController.js';
import { getCardActivity, getMyCards } from '../controllers/boardController.js';
import { deleteCardRoute, patchCard, patchCardMove } from '../controllers/cardController.js';
import { getComments, postComment } from '../controllers/commentController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/cards: the signed-in person's cards (Home), editing, moving and deleting a
// card, listing and adding its comments, and listing and uploading its files.
const router = Router();
router.get('/mine', requireAuth, getMyCards);
router.get('/:id/activity', requireAuth, getCardActivity);
router.get('/:id/comments', requireAuth, getComments);
router.post('/:id/comments', requireAuth, requireVerified, postComment);
router.get('/:id/attachments', requireAuth, getCardAttachments);
router.post('/:id/attachments/uploads', requireAuth, requireVerified, postUpload);
router.patch('/:id', requireAuth, requireVerified, patchCard);
router.patch('/:id/move', requireAuth, requireVerified, patchCardMove);
router.delete('/:id', requireAuth, requireVerified, deleteCardRoute);

export default router;
