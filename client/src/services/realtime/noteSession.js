import { applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { SOCKET_URL } from '../../lib/config.js';
import { getAccessToken, refreshSession } from '../api/http.js';

// One open note: a Yjs document and its awareness (cursors, names), kept in sync with the server's
// /notes namespace (server/src/realtime/notes.js). The editor (TipTap Collaboration) edits `doc`.
//
// - Joining sends this document's state vector; the server answers with what is missing and its
//   own vector, and this side then sends what the server lacks. So edits made while offline are
//   sent on reconnect, and nothing is lost by a dropped connection.
// - Each local edit is sent and acknowledged once the server has stored it ("saved").
// - Status: connecting, saving, saved, offline, revoked, deleted, error. `canEdit` follows role
//   changes (note:access).
// In mock mode (npm run dev) mocks/notes.js plays the server within this browser instead.

export async function openNoteSession(noteId, { onChange, canEdit = false }) {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  const state = { status: 'connecting', canEdit: false, error: null, unsaved: 0 };
  const set = (patch) => { Object.assign(state, patch); onChange({ ...state }); };
  if (__USE_MOCKS__) return (await import('../../mocks/notes.js')).openMockNoteSession(noteId, { doc, awareness, set, canEdit });

  const { io } = await import('socket.io-client');
  const socket = io(`${SOCKET_URL}/notes`, { auth: (send) => send({ token: getAccessToken() }), withCredentials: true });
  let joined = false;
  const ended = () => ['revoked', 'deleted'].includes(state.status);

  const send = (update) => {
    set({ unsaved: state.unsaved + 1, status: 'saving' });
    socket.timeout(10_000).emitWithAck('note:update', { noteId, update }).then(
      (answer) => { if (answer?.error) set({ error: answer.error }); },
      () => { /* no answer: the next join sends whatever the server lacks */ },
    ).finally(() => {
      const unsaved = Math.max(0, state.unsaved - 1);
      set({ unsaved, ...(!unsaved && joined && !ended() && { status: 'saved' }) });
    });
  };
  const sendAwareness = (clients) => {
    if (joined && clients.length) socket.emit('note:awareness', { noteId, update: encodeAwarenessUpdate(awareness, clients), clientId: doc.clientID });
  };

  doc.on('update', (update, origin) => {
    if (origin === 'remote' || !joined || !state.canEdit) return;
    send(update);
  });
  awareness.on('update', ({ added, updated, removed }, origin) => {
    if (origin !== 'remote') sendAwareness([...added, ...updated, ...removed]);
  });

  async function join() {
    try {
      const answer = await socket.timeout(10_000).emitWithAck('note:join', { noteId, stateVector: Y.encodeStateVector(doc), clientId: doc.clientID });
      if (answer?.error) { set({ status: 'error', error: answer.error }); return; }
      Y.applyUpdate(doc, new Uint8Array(answer.state), 'remote');
      joined = true;
      set({ canEdit: answer.canEdit, status: 'saved', error: null });
      const mine = Y.encodeStateAsUpdate(doc, new Uint8Array(answer.stateVector));
      if (answer.canEdit && mine.length > 2) send(mine);
      sendAwareness([doc.clientID]);
    } catch {
      set({ status: 'offline' });
    }
  }

  socket.on('connect', join);
  socket.on('disconnect', () => { joined = false; if (!ended()) set({ status: 'offline' }); });
  socket.on('connect_error', async (error) => {
    if (ended()) return;
    set({ status: 'offline' });
    // A refused sign-in (expired token): refresh it once, then connect again.
    if (error?.data?.status === 401) {
      try { await refreshSession(); socket.connect(); } catch { set({ status: 'error', error: 'Your session has ended. Log in again.' }); }
    }
  });
  socket.on('note:update', ({ noteId: id, update }) => { if (id === noteId) Y.applyUpdate(doc, new Uint8Array(update), 'remote'); });
  socket.on('note:awareness', ({ noteId: id, update }) => { if (id === noteId) applyAwarenessUpdate(awareness, new Uint8Array(update), 'remote'); });
  socket.on('note:joined', ({ noteId: id }) => { if (id === noteId) sendAwareness([doc.clientID]); });
  socket.on('note:left', ({ noteId: id, clientIds }) => { if (id === noteId) removeAwarenessStates(awareness, clientIds, 'remote'); });
  socket.on('note:access', ({ noteId: id, canEdit: allowed }) => { if (id === noteId) set({ canEdit: allowed }); });
  for (const [event, status] of [['note:revoked', 'revoked'], ['note:deleted', 'deleted']]) {
    socket.on(event, ({ noteId: id }) => {
      if (id !== noteId) return;
      set({ status, canEdit: false });
      socket.disconnect();
    });
  }

  return {
    doc,
    awareness,
    close() {
      if (joined) socket.emit('note:leave', { noteId });
      socket.disconnect();
      awareness.destroy();
      doc.destroy();
    },
  };
}
