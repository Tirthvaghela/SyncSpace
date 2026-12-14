import {
  acceptInvitation, declineInvitation, invitationDetails, inviteToWorkspace, listInvitations, resendInvitation, revokeInvitation,
} from '../services/invitationService.js';
import { changeMemberRole, removeMember } from '../services/memberService.js';
import { createWorkspace, currentWorkspace } from '../services/workspaceService.js';
import { renameWorkspace, transferOwnership } from '../services/workspaceSettingsService.js';
import { workspaceMonitoring } from '../services/monitoringService.js';
import { HttpError } from '../utils/httpError.js';
import { readInvitationChange, readInvites } from '../validators/invitation.js';
import { readMemberRemoval, readRoleChange } from '../validators/member.js';
import { readNewWorkspace, readOwnerTransfer, readWorkspaceUpdate } from '../validators/workspace.js';

export async function getCurrentWorkspace(req, res) {
  res.json({ success: true, message: 'OK', data: await currentWorkspace(req.user) });
}

// 201 with the new workspace; 200 with the same workspace when the request repeats one that
// already succeeded. The owner comes from the session, never from the body.
export async function postWorkspace(req, res) {
  const { workspace, created } = await createWorkspace(req.user, readNewWorkspace(req.body));
  res.status(created ? 201 : 200).json({ success: true, message: created ? 'Workspace created' : 'OK', data: workspace });
}

// 201 when at least one email was sent, otherwise 200 (for example a repeat of an earlier
// request). The workspace and the inviter come from the session.
export async function postInvites(req, res) {
  const result = await inviteToWorkspace(req.user, readInvites(req.body));
  res.status(result.sent ? 201 : 200).json({ success: true, message: result.sent ? 'Invitations sent' : 'OK', data: result });
}

// The invitation link (no sign-in needed). Any unusable link is the same 404.
export async function getInvite(req, res) {
  res.json({ success: true, message: 'OK', data: await invitationDetails(req.params.token) });
}

export async function postDeclineInvite(req, res) {
  res.json({ success: true, message: 'OK', data: await declineInvitation(req.params.token) });
}

// Signed in and verified. 200 with null, as the mock answers.
export async function postAcceptInvite(req, res) {
  res.json({ success: true, message: 'OK', data: await acceptInvitation(req.user, req.params.token) });
}

// PATCH /api/workspace/members/:userId: 200 with { member }; a repeat gets the first answer.
export async function patchMember(req, res) {
  const { status, body } = await changeMemberRole(req.user, req.params.userId, readRoleChange(req.body), { ip: req.ip });
  res.status(status).json({ success: true, message: 'OK', data: body });
}

// DELETE /api/workspace/members/:userId (your own id: leave the workspace): 200 with null.
export async function deleteMember(req, res) {
  const { status } = await removeMember(req.user, req.params.userId, readMemberRemoval(req.body), { ip: req.ip });
  res.status(status).json({ success: true, message: 'OK', data: null });
}

// GET /api/workspace/invitations: 200 with { invitations } (owners and admins).
export async function getInvitations(req, res) {
  res.json({ success: true, message: 'OK', data: await listInvitations(req.user) });
}

// POST /api/workspace/invitations/:id/resend: 200 with { invitation }; a repeat gets the first answer.
export async function postResendInvitation(req, res) {
  const { status, body } = await resendInvitation(req.user, req.params.id, readInvitationChange(req.body));
  res.status(status).json({ success: true, message: 'OK', data: body });
}

// DELETE /api/workspace/invitations/:id: 200 with { invitation }, its status "revoked".
export async function deleteInvitation(req, res) {
  const { status, body } = await revokeInvitation(req.user, req.params.id, readInvitationChange(req.body));
  res.status(status).json({ success: true, message: 'OK', data: body });
}

// PATCH /api/workspace (Settings): 200 with the workspace { id, name, slug, badge } (owners and admins).
export async function patchWorkspace(req, res) {
  res.json({ success: true, message: 'Workspace updated', data: await renameWorkspace(req.user, readWorkspaceUpdate(req.body)) });
}

// POST /api/workspace/owner (Settings): 200 with { owner, previousOwner } (the owner only).
export async function postOwner(req, res) {
  const { status, body } = await transferOwnership(req.user, readOwnerTransfer(req.body), { ip: req.ip });
  res.status(status).json({ success: true, message: 'Ownership transferred', data: body });
}

// GET /api/workspace/monitoring (Phase 5): the active workspace's monitoring, owners and admins only.
// The workspace comes from the session; nothing in the request can name another one, so any query
// parameter is refused rather than ignored. Never cached.
export async function getMonitoring(req, res) {
  if (Object.keys(req.query ?? {}).length) throw new HttpError(400, 'This page takes no parameters.');
  res.set('Cache-Control', 'no-store').json({ success: true, message: 'OK', data: await workspaceMonitoring(req.user) });
}
