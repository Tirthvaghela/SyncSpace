import { Router } from 'express';
import { getInvite, postAcceptInvite, postDeclineInvite } from '../controllers/workspaceController.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/invites: the link from an invitation email (<CLIENT_URL>/invite/<token>).
// No sign-in is needed to read or decline one; accepting needs a verified sign-in.
const router = Router();

// Per IP, like the verification and reset links (authLimits.token), but counted separately so
// opening invitation links never uses up the allowance for verifying or resetting.
const inviteLinkLimit = createRateLimiter({ name: 'invite-link', limit: 20, windowMs: 15 * 60 * 1000 });

router.get('/:token', inviteLinkLimit, getInvite);
router.post('/:token/decline', inviteLinkLimit, postDeclineInvite);
router.post('/:token/accept', inviteLinkLimit, requireAuth, requireVerified, postAcceptInvite);

export default router;
