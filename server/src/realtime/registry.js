// The Socket.io server attached to the HTTP server, if any, and the names of the rooms the
// server puts sockets in. No imports, so any module (auth included) can use it without cycles.
// Room names are only ever built here, from ids the server has checked; clients cannot join a
// room themselves in Socket.io.

let current = null;

/** Registers `io` as the server to publish through. Returns a function that unregisters it. */
export function useRealtime(io) {
  current = io;
  return () => { if (current === io) current = null; };
}

/** The attached Socket.io server, or null (then real-time updates are simply not sent). */
export const realtimeServer = () => current;

export const boardRoom = (boardId) => `board:${boardId}`;
export const userRoom = (userId) => `user:${userId}`;
// Every socket of one sign-in (session family), so logging out can end exactly those.
export const sessionRoom = (family) => `session:${family}`;
// The tabs shown as online in one workspace (presence.js). A tab is in it only after its presence
// update has been checked against the workspace's membership.
export const workspaceRoom = (workspaceId) => `workspace:${workspaceId}`;
