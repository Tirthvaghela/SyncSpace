import { Membership } from '../models/index.js';
import { revokeNoteAccess } from './notes.js';
import { hideMemberTabs, refreshMemberTabs } from './presence.js';
import { activeMembers, mayViewNow } from './publish.js';
import { realtimeServer, userRoom } from './registry.js';
import { logger } from '../utils/logger.js';

// What open connections learn when a workspace member's role changes or they are removed
// (src/services/memberService.js). Like every other publish, called only after the change has
// committed, and only by the first successful request; nothing here ever throws.

/**
 * Sends `name` with `payload` to the tabs of every member of the workspace who has it active right
 * now, and to `alsoTo` (the person just removed, who is no longer a member). Resolves when sent.
 */
export async function publishMembership(workspaceId, name, payload, { alsoTo = [] } = {}) {
  const io = realtimeServer();
  if (!io) return;
  try {
    const ids = (await Membership.find({ workspace: workspaceId }, { user: 1 })).map((m) => String(m.user));
    const members = await activeMembers(workspaceId, ids);
    for (const id of new Set([...members.keys(), ...alsoTo.map(String)])) io.to(userRoom(id)).emit(name, payload);
  } catch (error) {
    logger.error('realtime.membership_publish_failed', `Could not publish a membership change: ${error.message}`);
  }
}

/**
 * Applies a member's new access to their open connections at once: each of their sockets leaves
 * every board room whose board they may no longer open (a Viewer only keeps boards shared with
 * them; someone removed keeps none), and when they were removed, their presence tabs leave the
 * workspace, so the others see them go. New joins and HTTP requests are checked afresh anyway.
 */
export async function applyMemberAccess(workspaceId, userId, { removed = false } = {}) {
  const io = realtimeServer();
  if (!io) return;
  try {
    if (removed) hideMemberTabs(io.of('/'), workspaceId, userId);
    const sockets = await io.in(userRoom(String(userId))).fetchSockets();
    const boards = [...new Set(sockets.flatMap((s) => [...s.rooms].filter((r) => r.startsWith('board:')).map((r) => r.slice(6))))];
    const keep = new Set();
    for (const boardId of boards) if ((await mayViewNow(boardId, [String(userId)])).has(String(userId))) keep.add(boardId);
    for (const socket of sockets) {
      for (const room of socket.rooms) if (room.startsWith('board:') && !keep.has(room.slice(6))) socket.leave(room);
    }
  } catch (error) {
    logger.error('realtime.membership_apply_failed', `Could not apply a membership change to open connections: ${error.message}`);
  }
  // Open live notes (the /notes namespace) are checked against the new access too.
  await revokeNoteAccess(userId);
}

/** Sends `name` with `payload` to every open tab of one person (their user room). Never throws. */
export function publishToUser(userId, name, payload) {
  try {
    realtimeServer()?.to(userRoom(String(userId))).emit(name, payload);
  } catch (error) {
    logger.error('realtime.user_publish_failed', `Could not publish to a user: ${error.message}`);
  }
}

/**
 * After a board was shared with `userId` or no longer is (src/services/sharingService.js): their
 * sockets leave the rooms of boards they may no longer open (applyMemberAccess), and their presence
 * tabs are checked again, so nobody sees them on a board they lost and they see the others' places
 * as they may now. Resolves when done; never throws.
 */
export async function applyBoardAccess(workspaceId, userId) {
  await applyMemberAccess(workspaceId, userId);
  const io = realtimeServer();
  if (!io) return;
  try {
    await refreshMemberTabs(io.of('/'), workspaceId, userId);
  } catch (error) {
    logger.error('realtime.presence_refresh_failed', `Could not refresh presence after a sharing change: ${error.message}`);
  }
}
