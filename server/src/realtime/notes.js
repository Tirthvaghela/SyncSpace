import * as Y from 'yjs';
import { User } from '../models/index.js';
import { isFamilyActive } from '../services/auth/sessions.js';
import { acceptUpdate, openDoc, openEntry, releaseDoc, useNoteBroadcast } from '../services/noteDocs.js';
import { noteAccess, useNoteDeleted } from '../services/noteService.js';
import { authenticate } from './auth.js';
import { sessionRoom, userRoom } from './registry.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// Live notes (Phase N, Aadarsh): the /notes Socket.io namespace, next to the default one, which
// keeps board events and presence unchanged. Same sign-in check at the handshake (authenticate),
// and the same user and session rooms, so logging out or a password reset ends these sockets too
// (revoke.js). Every join is checked against the note's board (noteService.noteAccess); access
// changes (role, removal, sharing) are applied to open notes at once (revokeNoteAccess).
//
// Contract (agreed with Priyanka):
//   client → note:join     { noteId, stateVector?, clientId? }  ack { state, stateVector, canEdit, title } | { error }
//   client → note:update   { noteId, update }                   ack { ok: true } once stored | { error }
//   client → note:awareness{ noteId, update }                   relayed to the others (cursors, names)
//   client → note:leave    { noteId }
//   server → note:update   { noteId, update }                   another person's edit
//   server → note:awareness{ noteId, update }
//   server → note:joined   { noteId }                           someone joined: send your awareness again
//   server → note:left     { noteId, clientIds }                remove their cursors
//   server → note:access   { noteId, canEdit }                  your role changed
//   server → note:revoked  { noteId }                           you may no longer open it
//   server → note:deleted  { noteId }

export const NOTES_NAMESPACE = '/notes';
const OBJECT_ID = /^[a-f0-9]{24}$/;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_AWARENESS = 16 * 1024;
const noteRoom = (noteId) => `note:${noteId}`;
let namespace = null;

const asBytes = (value) => (value instanceof Uint8Array ? value : (value instanceof ArrayBuffer ? new Uint8Array(value) : null));
const reply = (ack) => (typeof ack === 'function' ? ack : () => {});
const errorText = (error) => (error?.status && error.status < 500 ? error.message : 'Something went wrong. Try again.');

// Leaves one note: the room, the open document, and the others remove this tab's cursors.
async function leaveNote(socket, noteId) {
  const joined = socket.data.notes.get(noteId);
  if (!joined) return;
  socket.data.notes.delete(noteId);
  socket.leave(noteRoom(noteId));
  if (joined.clientIds.size) socket.to(noteRoom(noteId)).emit('note:left', { noteId, clientIds: [...joined.clientIds] });
  await releaseDoc(noteId, socket.id).catch((error) => logger.error('notes.close_failed', `Could not close a note (${noteId}): ${error.message}`));
}

async function join(socket, payload, ack) {
  const answer = reply(ack);
  const noteId = payload?.noteId;
  try {
    if (typeof noteId !== 'string' || !OBJECT_ID.test(noteId)) return answer({ error: 'This note does not exist or was removed.' });
    const { userId, family } = socket.data.identity;
    // A sign-in that has ended since the connection opened may not join anything.
    const [user, active] = await Promise.all([User.findById(userId), isFamilyActive(family, userId)]);
    if (!user || !active) { socket.disconnect(true); return undefined; }
    const { note, role, board } = await noteAccess(user, noteId);
    const canEdit = ['owner', 'admin', 'member'].includes(role);
    const entry = await openDoc(noteId);
    entry.sockets.add(socket.id);
    const clientIds = new Set(Number.isSafeInteger(payload.clientId) ? [payload.clientId] : []);
    socket.data.notes.set(noteId, { canEdit, workspaceId: String(board.workspace), boardId: String(board._id), clientIds });
    socket.join(noteRoom(noteId));
    socket.to(noteRoom(noteId)).emit('note:joined', { noteId });
    count('notes.joins');
    logger.debug('notes.joined', 'Joined a note', { userId, noteId, canEdit, socketId: socket.id });
    const vector = asBytes(payload.stateVector);
    let state;
    try {
      state = Y.encodeStateAsUpdate(entry.doc, vector ?? undefined);
    } catch {
      state = Y.encodeStateAsUpdate(entry.doc); // a vector it cannot read: everything
    }
    return answer({ state, stateVector: Y.encodeStateVector(entry.doc), canEdit, title: note.title });
  } catch (error) {
    if (!error.status || error.status >= 500) logger.error('notes.open_failed', `Could not open a note: ${error.message}`, { noteId, error });
    else {
      count('notes.join_denied');
      logger.info('notes.join_denied', `note:join refused (${error.status})`, { noteId, status: error.status, userId: socket.data.identity?.userId });
    }
    return answer({ error: errorText(error) });
  }
}

async function update(socket, payload, ack) {
  const answer = reply(ack);
  const noteId = payload?.noteId;
  const joined = socket.data.notes.get(noteId);
  if (!joined) return answer({ error: 'Open the note first.' });
  if (!joined.canEdit) return answer({ error: 'You can read this note but not change it.' });
  const bytes = asBytes(payload.update);
  try {
    const entry = openEntry(noteId) ?? await openDoc(noteId);
    await acceptUpdate(entry, bytes, socket.data.identity.userId, socket.id);
    count('notes.edits'); // counted, never logged one by one
    return answer({ ok: true });
  } catch (error) {
    if (!error.status || error.status >= 500) {
      count('notes.edit_failures');
      logger.error('notes.edit_store_failed', `Could not store a note edit (${noteId}): ${error.message}`, { noteId, error });
    }
    return answer({ error: errorText(error) });
  }
}

function awareness(socket, payload) {
  const noteId = payload?.noteId;
  const joined = socket.data.notes.get(noteId);
  const bytes = asBytes(payload?.update);
  if (!joined || !bytes || bytes.length > MAX_AWARENESS) return;
  if (Number.isSafeInteger(payload.clientId)) joined.clientIds.add(payload.clientId);
  socket.to(noteRoom(noteId)).emit('note:awareness', { noteId, update: bytes });
}

/** Attaches the /notes namespace to `io`. Returns it. */
export function attachNotes(io) {
  const nsp = io.of(NOTES_NAMESPACE);
  namespace = nsp;
  nsp.use(authenticate);
  nsp.on('connection', (socket) => {
    const { userId, family, expiresAt } = socket.data.identity;
    socket.data.notes = new Map();
    socket.join(userRoom(userId));
    socket.join(sessionRoom(family));
    // Ends when the access token does; the client refreshes it and connects again.
    const timer = setTimeout(() => socket.disconnect(true), Math.min(MAX_TIMER_MS, Math.max(0, expiresAt - Date.now())));
    socket.on('note:join', (payload, ack) => { join(socket, payload, ack); });
    socket.on('note:update', (payload, ack) => { update(socket, payload, ack); });
    socket.on('note:awareness', (payload) => awareness(socket, payload));
    socket.on('note:leave', (payload) => { if (typeof payload?.noteId === 'string') leaveNote(socket, payload.noteId); });
    socket.on('disconnect', () => {
      clearTimeout(timer);
      for (const noteId of [...socket.data.notes.keys()]) leaveNote(socket, noteId);
    });
  });
  useNoteBroadcast((noteId, bytes, exceptSocketId) => {
    const room = nsp.to(noteRoom(noteId));
    (exceptSocketId ? room.except(exceptSocketId) : room).emit('note:update', { noteId, update: bytes });
  });
  useNoteDeleted((noteId) => {
    nsp.to(noteRoom(noteId)).emit('note:deleted', { noteId });
    for (const socket of nsp.sockets.values()) {
      if (socket.data.notes?.delete(noteId)) socket.leave(noteRoom(noteId));
    }
  });
  return nsp;
}

/** Stops publishing through the namespace (on shutdown). */
export function detachNotes() {
  namespace = null;
  useNoteBroadcast(() => {});
  useNoteDeleted(() => {});
}

/**
 * After a member's role changed, they were removed, or a board's sharing changed: checks every
 * note this person has open again. Lost access: they leave it and get note:revoked. A different
 * role: note:access with whether they may edit now. Resolves when done; never throws.
 */
export async function revokeNoteAccess(userId) {
  if (!namespace) return;
  try {
    // This process's live sockets of that person (one server instance until Redis).
    const sockets = [...namespace.sockets.values()].filter((s) => s.data.identity?.userId === String(userId));
    if (!sockets.length) return;
    const user = await User.findById(userId);
    for (const socket of sockets) {
      for (const [noteId, joined] of [...(socket.data.notes ?? [])]) {
        let canEdit = null;
        try {
          if (user) canEdit = ['owner', 'admin', 'member'].includes((await noteAccess(user, noteId)).role);
        } catch { /* no longer allowed */ }
        if (canEdit === null) {
          await leaveNote(socket, noteId);
          socket.emit('note:revoked', { noteId });
          count('notes.revoked');
          logger.info('notes.revoked', 'Closed a note whose access ended', { userId: String(userId), noteId });
        } else if (canEdit !== joined.canEdit) {
          joined.canEdit = canEdit;
          socket.emit('note:access', { noteId, canEdit });
        }
      }
    }
  } catch (error) {
    logger.error('notes.access_apply_failed', `Could not apply an access change to open notes: ${error.message}`);
  }
}
