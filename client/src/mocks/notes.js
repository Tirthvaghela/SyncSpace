import { applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { useMockControl } from './control.js';
import { readDb, writeDb } from './db.js';

// Mock stand-in for the /notes namespace (services/realtime/noteSession.js): the document is kept
// in this browser (localStorage) and other tabs of this browser edit it with you through a
// BroadcastChannel, so the editor, cursors and saving states can be worked on without a server.
// It proves nothing about the server: the real sync and storage are tested in server/tests.
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('syncspace-mock-notes') : null;
const key = (noteId) => `syncspace.mock.note.${noteId}`;
const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

// Plain text, as the server keeps it for the list's excerpt.
function textOf(node, out) {
  if (node instanceof Y.XmlText) { out.push(node.toString().replace(/<[^>]*>/g, '')); return; }
  node.toArray().forEach((child) => textOf(child, out));
  if (node instanceof Y.XmlElement) out.push(' ');
}
const plain = (doc) => { const out = []; textOf(doc.getXmlFragment('default'), out); return out.join('').replace(/\s+/g, ' ').trim(); };

export function openMockNoteSession(noteId, { doc, awareness, set, canEdit }) {
  try {
    const saved = localStorage.getItem(key(noteId));
    if (saved) Y.applyUpdate(doc, fromBase64(saved), 'remote');
  } catch { /* nothing saved, or storage blocked */ }
  const persist = () => {
    try {
      localStorage.setItem(key(noteId), toBase64(Y.encodeStateAsUpdate(doc)));
      const db = readDb();
      const note = db.notes?.find((n) => n.id === noteId);
      if (note) { note.text = plain(doc); note.updatedAt = new Date().toISOString(); writeDb(db); }
    } catch { /* storage full or blocked: the document still works in this tab */ }
  };
  // The dev panel's (and tests') "offline" knob, as the real session's disconnect: edits stay in
  // this tab's document and nothing is stored or sent; on reconnect the stored copy and this one
  // are merged (as the real join's state-vector exchange does), then everything is stored.
  let offline = useMockControl.getState().offline;
  const onUpdate = (update, origin) => {
    if (origin === 'remote' || offline) return;
    set({ status: 'saving' });
    channel?.postMessage({ noteId, kind: 'update', update });
    persist();
    setTimeout(() => { if (!offline) set({ status: 'saved' }); }, 150);
  };
  const onAwareness = ({ added, updated, removed }, origin) => {
    if (origin !== 'remote' && !offline) channel?.postMessage({ noteId, kind: 'awareness', update: encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed]) });
  };
  const onMessage = ({ data }) => {
    if (data?.noteId !== noteId || offline) return;
    if (data.kind === 'update') Y.applyUpdate(doc, data.update, 'remote');
    if (data.kind === 'awareness') applyAwarenessUpdate(awareness, data.update, 'remote');
  };
  const rejoin = () => {
    set({ status: 'connecting' });
    setTimeout(() => {
      if (offline) return;
      try {
        const saved = localStorage.getItem(key(noteId));
        if (saved) Y.applyUpdate(doc, fromBase64(saved), 'remote');
      } catch { /* nothing stored */ }
      persist();
      channel?.postMessage({ noteId, kind: 'update', update: Y.encodeStateAsUpdate(doc) });
      set({ status: 'saved', error: null });
    }, 200);
  };
  const stopWatching = useMockControl.subscribe((knobs) => {
    if (knobs.offline === offline) return;
    offline = knobs.offline;
    if (offline) set({ status: 'offline' });
    else rejoin();
  });
  doc.on('update', onUpdate);
  awareness.on('update', onAwareness);
  channel?.addEventListener('message', onMessage);
  queueMicrotask(() => set(offline ? { status: 'offline', canEdit, error: null } : { status: 'saved', canEdit, error: null }));
  return {
    doc,
    awareness,
    close() {
      stopWatching();
      channel?.removeEventListener('message', onMessage);
      awareness.destroy();
      doc.destroy();
    },
  };
}
