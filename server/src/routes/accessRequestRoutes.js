import { Router } from 'express';
import { postAccessRequest } from '../controllers/accessRequestController.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/access-requests: "Ask for access" on a page the person's role may not open.
const router = Router();

router.post('/', requireAuth, requireVerified, postAccessRequest);

export default router;
