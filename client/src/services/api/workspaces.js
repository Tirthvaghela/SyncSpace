import { request } from './http.js';

export const workspacesApi = {
  current: () => request('get', '/workspace'),
  create: (body) => request('post', '/workspaces', body),
  invite: (invites) => request('post', '/workspace/invites', { invites }),
  // Pending invitations (owners and admins): { invitations }; resend and revoke answer { invitation }.
  invitations: () => request('get', '/workspace/invitations'),
  resendInvitation: (id, clientMutationId) => request('post', `/workspace/invitations/${encodeURIComponent(id)}/resend`, { clientMutationId }),
  revokeInvitation: (id, clientMutationId) => request('delete', `/workspace/invitations/${encodeURIComponent(id)}`, { clientMutationId }),
  activity: () => request('get', '/activity'),
  requestAccess: (page) => request('post', '/access-requests', { page }),
  // { member }. Leaving is removing yourself.
  changeRole: (userId, role, clientMutationId) => request('patch', `/workspace/members/${encodeURIComponent(userId)}`, { role, clientMutationId }),
  removeMember: (userId, clientMutationId) => request('delete', `/workspace/members/${encodeURIComponent(userId)}`, { clientMutationId }),
  // Settings. Rename (owners and admins): `currentName` is the name being edited from; answers the workspace.
  rename: (name, currentName) => request('patch', '/workspace', { name, currentName }),
  // The owner only, to an admin: { owner, previousOwner }.
  transferOwnership: (userId, clientMutationId) => request('post', '/workspace/owner', { userId, clientMutationId }),
  // Owners and admins: this workspace's monitoring figures (server/src/services/monitoringService.js).
  monitoring: () => request('get', '/workspace/monitoring'),
};
