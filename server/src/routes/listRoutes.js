import { Router } from 'express';
import { patchList } from '../controllers/boardController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/lists: renaming, archiving and unarchiving a list. Lists are added through
// POST /api/boards/:id/lists.
const router = Router();
router.patch('/:id', requireAuth, requireVerified, patchList);

export default router;
