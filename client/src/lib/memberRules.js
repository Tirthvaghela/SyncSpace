// Who may change or remove whom in the workspace: the same rules as the server
// (server/src/services/memberService.js). UI convenience only; the server decides.
// - Owners manage every member but themselves; admins manage members and viewers only.
// - Nobody changes their own role. The owner is never changed or removed and cannot leave.

export const ROLE_LABELS = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' };

/**
 * What `actor` (role and id) may do to `member`: `roles`, the roles it may give them (their
 * current one included, so a select can show it), and `remove`. Both empty/false when nothing.
 */
export function memberActions({ role, userId }, member) {
  const none = { roles: [], remove: false };
  if (member.id === userId || member.role === 'owner') return none;
  if (role === 'owner') return { roles: ['admin', 'member', 'viewer'], remove: true };
  if (role === 'admin' && member.role !== 'admin') return { roles: ['member', 'viewer'], remove: true };
  return none;
}

/** Everyone but the owner may leave. */
export const canLeave = (role) => Boolean(role) && role !== 'owner';
