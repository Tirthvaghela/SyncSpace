import { jest } from '@jest/globals';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import * as Y from 'yjs';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Note, NoteUpdate } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { acceptUpdate, FRAGMENT, flushNotes, noteText, openDoc, resetNoteDocs } from '../../src/services/noteDocs.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, SECRET, createBoard, pause, person, startRealtimeServer, workspaceOf,
} from './helpers.js';

// Live notes over the real /notes namespace (src/realtime/notes.js), with real Socket.io clients
// and real Yjs documents, against a real MongoDB. No mocks.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(60_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_live_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  rt = await startRealtimeServer();
});
afterEach(async () => {
  await rt?.stop();
  resetNoteDocs();
  jest.restoreAllMocks();
});

async function login(user) {
  const res = await request(app).post('/api/auth/login').send({ email: user.email, password: 'correct-horse-battery-9' }).expect(200);
  return { token: res.body.data.accessToken, cookie: res.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0] };
}
const api = (token) => ({
  post: (path, body) => request(app).post(path).set('Authorization', `Bearer ${token}`).send(body),
  put: (path, body) => request(app).put(path).set('Authorization', `Bearer ${token}`).send(body),
  patch: (path, body) => request(app).patch(path).set('Authorization', `Bearer ${token}`).send(body),
  del: (path, body) => request(app).delete(path).set('Authorization', `Bearer ${token}`).send(body),
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
});

// An editor as the frontend makes one: a Yjs document synced through the /notes socket.
function editor(token, { doc = new Y.Doc() } = {}) {
  const c = { doc, acks: [], events: [], noteId: null };
  c.connect = () => {
    c.socket = connectClient(`${rt.url}/notes`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    c.socket.on('note:update', ({ noteId, update }) => { if (noteId === c.noteId) Y.applyUpdate(doc, new Uint8Array(update), 'remote'); });
    for (const name of ['note:revoked', 'note:deleted', 'note:access', 'note:left', 'note:joined', 'note:awareness']) c.socket.on(name, (p) => c.events.push([name, p]));
    return new Promise((resolve, reject) => { c.socket.once('connect', resolve); c.socket.once('connect_error', reject); });
  };
  doc.on('update', (update, origin) => {
    if (origin === 'remote' || !c.noteId || !c.socket?.connected) return;
    c.acks.push(c.socket.timeout(5000).emitWithAck('note:update', { noteId: c.noteId, update }));
  });
  c.join = async (noteId) => {
    const res = await c.socket.timeout(5000).emitWithAck('note:join', { noteId, stateVector: Y.encodeStateVector(doc), clientId: doc.clientID });
    if (res.error) return res;
    c.noteId = noteId;
    Y.applyUpdate(doc, new Uint8Array(res.state), 'remote');
    // Whatever this editor has that the server lacks (edits made while offline).
    const mine = Y.encodeStateAsUpdate(doc, new Uint8Array(res.stateVector));
    if (res.canEdit && mine.length > 2) c.acks.push(c.socket.timeout(5000).emitWithAck('note:update', { noteId, update: mine }));
    return res;
  };
  c.type = (text) => doc.transact(() => {
    const fragment = doc.getXmlFragment(FRAGMENT);
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    t.insert(0, text);
    p.insert(0, [t]);
    fragment.insert(fragment.length, [p]);
  });
  c.settled = async () => Promise.all(c.acks.splice(0));
  c.text = () => noteText(doc);
  c.close = () => c.socket?.disconnect();
  return c;
}
const until = async (check, ms = 3000) => {
  const start = Date.now();
  while (!check() && Date.now() - start < ms) await pause(20);
  return check();
};

// Tirth owns team-3 with Mimansa and Priyanka (members) and Vera (Viewer, Sprint shared);
// Ada has her own workspace. One note on Sprint.
async function team() {
  const [owner, member, other, vera, ada] = await Promise.all(['Tirth', 'Mimansa', 'Priyanka', 'Vera', 'Ada'].map((f, i) => person(f, i + 1, passwordHash)));
  const workspace = await workspaceOf(owner, 'team-3', [[member, 'member'], [other, 'member'], [vera, 'viewer']]);
  await workspaceOf(ada, 'elsewhere');
  const s = Object.fromEntries(await Promise.all(Object.entries({ owner, member, other, vera, ada }).map(async ([k, u]) => [k, await login(u)])));
  const board = await createBoard(s.owner.token);
  await Board.updateOne({ _id: board.id }, { viewers: [vera._id] });
  const note = (await api(s.member.token).post('/api/notes', { boardId: board.id, title: 'Live', clientMutationId: mid() }).expect(201)).body.data.note;
  return { owner, member, other, vera, ada, workspace, s, board, note };
}

describe('connecting and joining', () => {
  test('no sign-in, no connection', async () => {
    const socket = connectClient(`${rt.url}/notes`, { auth: {}, transports: ['websocket'], reconnection: false, forceNew: true });
    const error = await new Promise((resolve) => { socket.once('connect_error', resolve); });
    expect(error.message).toBe('Your session has ended. Log in again.');
    socket.disconnect();
  });

  test('members edit; a Viewer of a shared board reads only; others are refused', async () => {
    const x = await team();
    const [m, v, a] = [editor(x.s.other.token), editor(x.s.vera.token), editor(x.s.ada.token)];
    await Promise.all([m.connect(), v.connect(), a.connect()]);
    expect(await m.join(x.note.id)).toMatchObject({ canEdit: true, title: 'Live' });
    expect(await v.join(x.note.id)).toMatchObject({ canEdit: false });
    expect(await a.join(x.note.id)).toEqual({ error: 'This note does not exist or was removed.' });
    expect(await m.join('not-an-id')).toEqual({ error: 'This note does not exist or was removed.' });
    v.type('viewer words');
    expect(await v.settled()).toEqual([{ error: 'You can read this note but not change it.' }]);
    expect(await a.socket.timeout(2000).emitWithAck('note:update', { noteId: x.note.id, update: new Uint8Array([0, 0]) })).toEqual({ error: 'Open the note first.' });
    await flushNotes();
    expect((await Note.findById(x.note.id)).text).toBe('');
    [m, v, a].forEach((c) => c.close());
  });

  test('a Viewer whose board is not shared is refused', async () => {
    const x = await team();
    await Board.updateOne({ _id: x.board.id }, { viewers: [] });
    const v = editor(x.s.vera.token);
    await v.connect();
    expect(await v.join(x.note.id)).toEqual({ error: "You don't have permission to do that." });
    v.close();
  });
});

describe('editing together', () => {
  test('two people typing at the same time end with the same document, stored', async () => {
    const x = await team();
    const [a, b] = [editor(x.s.member.token), editor(x.s.other.token)];
    await Promise.all([a.connect(), b.connect()]);
    await Promise.all([a.join(x.note.id), b.join(x.note.id)]);
    for (let i = 0; i < 5; i += 1) { a.type(`alpha${i}`); b.type(`beta${i}`); }
    expect((await Promise.all([a.settled(), b.settled()])).flat().every((r) => r.ok)).toBe(true);
    expect(await until(() => a.text() === b.text() && a.text().split(' ').length === 10)).toBe(true);
    const words = a.text().split(' ').sort();
    expect(words).toEqual(['alpha0', 'alpha1', 'alpha2', 'alpha3', 'alpha4', 'beta0', 'beta1', 'beta2', 'beta3', 'beta4']);
    // A third person joining later gets the whole document.
    const c = editor(x.s.owner.token);
    await c.connect();
    await c.join(x.note.id);
    expect(c.text()).toBe(a.text());
    await flushNotes();
    expect((await Note.findById(x.note.id)).text).toBe(a.text());
    [a, b, c].forEach((e) => e.close());
  });

  test('edits made while disconnected are sent on reconnect, and reach the others', async () => {
    const x = await team();
    const [a, b] = [editor(x.s.member.token), editor(x.s.other.token)];
    await Promise.all([a.connect(), b.connect()]);
    await Promise.all([a.join(x.note.id), b.join(x.note.id)]);
    a.type('online');
    await a.settled();
    a.close();
    a.type('offline one');
    a.type('offline two'); // not sent: no connection
    b.type('meanwhile');
    await b.settled();
    await a.connect();
    await a.join(x.note.id);
    await a.settled();
    expect(await until(() => b.text().includes('offline two') && a.text().includes('meanwhile'))).toBe(true);
    expect(a.text()).toBe(b.text());
    [a, b].forEach((e) => e.close());
  });
});

describe('persistence', () => {
  test('a graceful restart folds every acknowledged edit into the note', async () => {
    const x = await team();
    const a = editor(x.s.member.token);
    await a.connect();
    await a.join(x.note.id);
    a.type('before restart');
    await a.settled();
    await rt.stop(); // closes Socket.io, folding open notes first
    rt = await startRealtimeServer();
    expect(await Note.findById(x.note.id)).toMatchObject({ text: 'before restart' });
    expect(await NoteUpdate.countDocuments({ note: x.note.id })).toBe(0);
    const b = editor(x.s.other.token);
    await b.connect();
    await b.join(x.note.id);
    expect(b.text()).toBe('before restart');
    b.close();
  });

  test('shutdown folds an open note before it returns, even with nobody connected and the pause not over', async () => {
    const x = await team();
    const entry = await openDoc(x.note.id);
    const doc = new Y.Doc();
    doc.getXmlFragment(FRAGMENT).insert(0, [new Y.XmlText('pending fold')]);
    await acceptUpdate(entry, Y.encodeStateAsUpdate(doc), x.member._id);
    await rt.realtime.close(); // within the 1 s pause: only the shutdown flush folds it now
    expect(await Note.findById(x.note.id)).toMatchObject({ text: 'pending fold', version: 1 });
    expect(await NoteUpdate.countDocuments({ note: x.note.id })).toBe(0);
    await new Promise((resolve) => { rt.server.close(resolve); });
    rt = null;
  });

  test('a crash after acknowledging, before any fold: the next server has every acknowledged edit', async () => {
    const x = await team();
    const a = editor(x.s.member.token);
    await a.connect();
    await a.join(x.note.id);
    a.type('acknowledged one');
    a.type('acknowledged two');
    expect((await a.settled()).every((r) => r.ok)).toBe(true);
    resetNoteDocs(); // the process dies: in-memory documents are gone, nothing was folded
    expect((await Note.findById(x.note.id)).text).toBe('');
    expect(await NoteUpdate.countDocuments({ note: x.note.id })).toBeGreaterThan(0);
    await rt.stop();
    rt = await startRealtimeServer();
    const b = editor(x.s.other.token);
    await b.connect();
    await b.join(x.note.id);
    expect(b.text()).toBe('acknowledged one acknowledged two');
    b.close();
  });
});

describe('access changing during a session', () => {
  test('sharing revoked: the Viewer is told and leaves the note', async () => {
    const x = await team();
    const v = editor(x.s.vera.token);
    await v.connect();
    await v.join(x.note.id);
    await api(x.s.owner.token).del(`/api/boards/${x.board.id}/viewers/${x.vera._id}`, { clientMutationId: mid() }).expect(200);
    expect(await until(() => v.events.some(([e]) => e === 'note:revoked'))).toBe(true);
    expect(await v.socket.timeout(2000).emitWithAck('note:awareness', { noteId: x.note.id, update: new Uint8Array([1]) }).catch(() => 'no ack')).toBe('no ack');
    v.close();
  });

  test('removed from the workspace mid-edit: further edits are refused', async () => {
    const x = await team();
    const a = editor(x.s.other.token);
    await a.connect();
    await a.join(x.note.id);
    a.type('kept');
    await a.settled();
    await api(x.s.owner.token).del(`/api/workspace/members/${x.other._id}`, { clientMutationId: mid() }).expect(200);
    expect(await until(() => a.events.some(([e]) => e === 'note:revoked'))).toBe(true);
    a.type('after removal');
    expect(await a.settled()).toEqual([{ error: 'Open the note first.' }]);
    await flushNotes();
    expect((await Note.findById(x.note.id)).text).toBe('kept');
    a.close();
  });

  test('a member made a Viewer of a board not shared with them loses it; a Viewer made a member may edit', async () => {
    const x = await team();
    const [a, v] = [editor(x.s.other.token), editor(x.s.vera.token)];
    await Promise.all([a.connect(), v.connect()]);
    await Promise.all([a.join(x.note.id), v.join(x.note.id)]);
    await api(x.s.owner.token).patch(`/api/workspace/members/${x.other._id}`, { role: 'viewer', clientMutationId: mid() }).expect(200);
    expect(await until(() => a.events.some(([e]) => e === 'note:revoked'))).toBe(true);
    await api(x.s.owner.token).patch(`/api/workspace/members/${x.vera._id}`, { role: 'member', clientMutationId: mid() }).expect(200);
    expect(await until(() => v.events.some(([e, p]) => e === 'note:access' && p.canEdit === true))).toBe(true);
    v.type('now I can');
    expect(await v.settled()).toEqual([{ ok: true }]);
    [a, v].forEach((e) => e.close());
  });

  test('logging out ends the notes connection too', async () => {
    const x = await team();
    const a = editor(x.s.member.token);
    await a.connect();
    await a.join(x.note.id);
    const closed = new Promise((resolve) => { a.socket.once('disconnect', resolve); });
    await request(app).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', x.s.member.cookie).expect(200);
    expect(await closed).toBe('io server disconnect');
  });
});

describe('cursors, deletion and restore', () => {
  test('awareness (cursors) reaches the others; leaving removes the leaver\'s cursors', async () => {
    const x = await team();
    const [a, b] = [editor(x.s.member.token), editor(x.s.other.token)];
    await Promise.all([a.connect(), b.connect()]);
    await a.join(x.note.id);
    await b.join(x.note.id);
    expect(await until(() => a.events.some(([e]) => e === 'note:joined'))).toBe(true);
    a.socket.emit('note:awareness', { noteId: x.note.id, update: new Uint8Array([7, 7, 7]), clientId: a.doc.clientID });
    expect(await until(() => b.events.some(([e]) => e === 'note:awareness'))).toBe(true);
    a.close();
    expect(await until(() => b.events.some(([e, p]) => e === 'note:left' && p.clientIds.includes(a.doc.clientID)))).toBe(true);
    b.close();
  });

  test('a deleted note: everyone in it is told, and their edits are refused', async () => {
    const x = await team();
    const [a, b] = [editor(x.s.member.token), editor(x.s.other.token)];
    await Promise.all([a.connect(), b.connect()]);
    await Promise.all([a.join(x.note.id), b.join(x.note.id)]);
    await api(x.s.member.token).del(`/api/notes/${x.note.id}`, { clientMutationId: mid() }).expect(200);
    expect(await until(() => [a, b].every((c) => c.events.some(([e]) => e === 'note:deleted')))).toBe(true);
    b.type('too late');
    expect(await b.settled()).toEqual([{ error: 'Open the note first.' }]);
    expect(await NoteUpdate.countDocuments()).toBe(0);
    [a, b].forEach((e) => e.close());
  });

  test('a restore reaches open editors as an ordinary edit', async () => {
    const x = await team();
    const a = editor(x.s.member.token);
    await a.connect();
    await a.join(x.note.id);
    a.type('first');
    await a.settled();
    await flushNotes(); // the first version is snapshotted
    a.type('second');
    await a.settled();
    const [snapshot] = (await api(x.s.other.token).get(`/api/notes/${x.note.id}/history`).expect(200)).body.data.snapshots;
    await api(x.s.other.token).post(`/api/notes/${x.note.id}/history/${snapshot.id}/restore`, { clientMutationId: mid() }).expect(200);
    expect(await until(() => a.text() === 'first')).toBe(true);
    a.close();
  });
});
