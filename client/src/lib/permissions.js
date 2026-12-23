const EDIT = ['owner', 'admin', 'member'];
const ADMIN = ['owner', 'admin'];

// UI convenience only. The server enforces the same table on every request.
const RULES = {
  'workspace:invite': ADMIN, 'workspace:roles': ADMIN, 'board:share': ADMIN,
  'workspace:edit': ADMIN, 'workspace:transfer': ['owner'],
  'settings:view': [...EDIT, 'viewer'], 'monitoring:view': ADMIN, 'members:view': ADMIN,
  'board:create': EDIT, 'board:edit': EDIT, 'list:edit': EDIT, 'card:edit': EDIT, 'note:edit': EDIT,
  'comment:create': EDIT, 'file:upload': EDIT,
  'board:view': [...EDIT, 'viewer'], 'note:view': [...EDIT, 'viewer'],
};

export function roleCan(role, action, resource) {
  if (!RULES[action]?.includes(role)) return false;
  if (role === 'viewer' && resource && 'sharedWithGuests' in resource) return resource.sharedWithGuests;
  return true;
}
export const ownsComment = (userId, comment) => comment.authorId === userId;
