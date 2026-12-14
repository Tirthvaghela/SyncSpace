import { Router } from 'express';
import { deleteCommentRoute, patchComment, putReaction } from '../controllers/commentController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/comments: editing and deleting one's own comment, and reacting to any comment. Comments are listed and
// added through /api/cards/:id/comments.
const router = Router();

router.patch('/:id', requireAuth, requireVerified, patchComment);
router.put('/:id/reactions', requireAuth, requireVerified, putReaction);
router.delete('/:id', requireAuth, requireVerified, deleteCommentRoute);

export default router;
