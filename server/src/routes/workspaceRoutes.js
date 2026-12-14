import { Router } from 'express';
import {
  deleteInvitation, deleteMember, getCurrentWorkspace, getInvitations, getMonitoring, patchMember, patchWorkspace, postInvites, postOwner, postResendInvitation, postWorkspace,
} from '../controllers/workspaceController.js';
import { createRateLimiter } from '../middleware/rateLimiter.js';
import { requireAuth } from '../middleware/requireAuth.js';
import { requireVerified } from '../middleware/requireVerified.js';

// Mounted at /api/workspace: the signed-in person's active workspace.
const router = Router();
router.get('/', requireAuth, getCurrentWorkspace);

// Settings (Phase 4): renaming (owners and admins) and transferring ownership to an admin (the owner).
// See workspaceSettingsService.js.
router.patch('/', requireAuth, requireVerified, patchWorkspace);
router.post('/owner', requireAuth, requireVerified, postOwner);

// Monitoring (Phase 5): the active workspace's own figures, for its owners and admins. See
// monitoringService.js; the server-wide operator metrics stay at GET /api/health/metrics.
router.get('/monitoring', requireAuth, requireVerified, getMonitoring);

// Each request may email up to 20 people, so it has its own limit per IP on top of the
// general API limit. failClosed: it guards email sending (src/middleware/rateLimiter.js).
const inviteLimit = createRateLimiter({ name: 'workspace-invite', limit: 20, windowMs: 60 * 60 * 1000, failClosed: true });
router.post('/invites', inviteLimit, requireAuth, requireVerified, postInvites);

// Pending invitations (owners and admins). A resend emails a new link, so it counts towards the
// same limit as inviting. See invitationService.js.
router.get('/invitations', requireAuth, requireVerified, getInvitations);
router.post('/invitations/:id/resend', inviteLimit, requireAuth, requireVerified, postResendInvitation);
router.delete('/invitations/:id', requireAuth, requireVerified, deleteInvitation);

// Changing a member's role, removing a member, or leaving (your own id). See memberService.js.
router.patch('/members/:userId', requireAuth, requireVerified, patchMember);
router.delete('/members/:userId', requireAuth, requireVerified, deleteMember);

// Mounted at /api/workspaces: the collection, for creating one during onboarding.
export const workspacesRouter = Router();
workspacesRouter.post('/', requireAuth, requireVerified, postWorkspace);

export default router;
