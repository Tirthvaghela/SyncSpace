import { Router } from 'express';
import {
  deleteNoteRoute, getNoteHistory, getNotes, getOneNote, patchNote, postNote, postRestore,
} from '../controllers/noteController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/notes. Reads need a session, as for boards; writes a verified account.
const router = Router();

router.get('/', requireAuth, getNotes);
router.post('/', requireAuth, requireVerified, postNote);
router.get('/:id', requireAuth, getOneNote);
router.patch('/:id', requireAuth, requireVerified, patchNote);
router.delete('/:id', requireAuth, requireVerified, deleteNoteRoute);
router.get('/:id/history', requireAuth, getNoteHistory);
router.post('/:id/history/:snapshotId/restore', requireAuth, requireVerified, postRestore);

export default router;
