import { Router } from 'express';
import { getActivity } from '../controllers/boardController.js';
import { requireAuth } from '../middleware/requireAuth.js';

// Mounted at /api/activity: recent activity on the boards the person may open (Home).
const router = Router();
router.get('/', requireAuth, getActivity);

export default router;
