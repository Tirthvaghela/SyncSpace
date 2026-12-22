export const EVENTS = {
  boardJoin: 'board:join', boardLeave: 'board:leave',
  cardCreated: 'card:created', cardUpdated: 'card:updated', cardMoved: 'card:moved', cardDeleted: 'card:deleted',
  listCreated: 'list:created', listUpdated: 'list:updated', listMoved: 'list:moved', listDeleted: 'list:deleted',
  commentCreated: 'comment:created', commentUpdated: 'comment:updated', commentDeleted: 'comment:deleted',
  attachmentCreated: 'attachment:created', attachmentDeleted: 'attachment:deleted',
  presence: 'presence:update', notification: 'notification:new', error: 'error',
  memberUpdated: 'workspace:member-updated', memberRemoved: 'workspace:member-removed',
  workspaceUpdated: 'workspace:updated',
  boardShared: 'board:shared', boardUnshared: 'board:unshared',
};
