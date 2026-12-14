import { jest } from '@jest/globals';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import * as Y from 'yjs';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Note } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { FRAGMENT, flushNotes, noteText, resetNoteDocs } from '../../src/services/noteDocs.js';
import { useTestDatabase } from '../setup/database.js';
import { createBoard, pause, person, SECRET, startRealtimeServer, workspaceOf } from './helpers.js';

// Card embeds in live notes (client/src/features/notes/CardEmbed.jsx) over the real /notes
// namespace: the block holds only a card id, reaches every editor, is stored and comes back on
// a fresh join, and adds nothing about the card to the note's search text. Real Socket.io
// clients, real Yjs documents, real MongoDB; no server change was needed for them.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(60_000);

let passwordHash;
let rt;
let seq = 0;
const mid = () => { seq += 1; return `m_embed_${seq}`; };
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

const login = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: 'correct-horse-battery-9' }).expect(200)).body.data.accessToken;

// An editor as the frontend makes one (as in notes.test.js): a Yjs document synced through /notes.
function editor(token) {
  const doc = new Y.Doc();
  const c = { doc, acks: [], noteId: null };
  c.connect = () => {
    c.socket = connectClient(`${rt.url}/notes`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    c.socket.on('note:update', ({ noteId, update }) => { if (noteId === c.noteId) Y.applyUpdate(doc, new Uint8Array(update), 'remote'); });
    return new Promise((resolve, reject) => { c.socket.once('connect', resolve); c.socket.once('connect_error', reject); });
  };
  doc.on('update', (update, origin) => {
    if (origin === 'remote' || !c.noteId || !c.socket?.connected) return;
    c.acks.push(c.socket.timeout(5000).emitWithAck('note:update', { noteId: c.noteId, update }));
  });
  c.join = async (noteId) => {
    const res = await c.socket.timeout(5000).emitWithAck('note:join', { noteId, stateVector: Y.encodeStateVector(doc), clientId: doc.clientID });
    if (!res.error) { c.noteId = noteId; Y.applyUpdate(doc, new Uint8Array(res.state), 'remote'); }
    return res;
  };
  c.settled = async () => Promise.all(c.acks.splice(0));
  c.close = () => c.socket?.disconnect();
  // What TipTap writes for "Related card:" then an embed of `cardId`.
  c.writeEmbed = (cardId) => doc.transact(() => {
    const fragment = doc.getXmlFragment(FRAGMENT);
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    t.insert(0, 'Related card:');
    p.insert(0, [t]);
    const embed = new Y.XmlElement('cardEmbed');
    embed.setAttribute('cardId', cardId);
    fragment.insert(fragment.length, [p, embed]);
  });
  c.embeds = () => c.doc.getXmlFragment(FRAGMENT).toArray().filter((n) => n instanceof Y.XmlElement && n.nodeName === 'cardEmbed').map((n) => n.getAttributes());
  return c;
}
const until = async (check, ms = 3000) => {
  const start = Date.now();
  while (!check() && Date.now() - start < ms) await pause(20);
  return check();
};

async function team() {
  const [owner, member, vera] = await Promise.all(['Tirth', 'Mimansa', 'Vera'].map((f, i) => person(f, i + 1, passwordHash)));
  await workspaceOf(owner, 'team-3', [[member, 'member'], [vera, 'viewer']]);
  const tokens = { owner: await login(owner), member: await login(member), vera: await login(vera) };
  const board = await createBoard(tokens.owner);
  await Board.updateOne({ _id: board.id }, { viewers: [vera._id] });
  const note = (await request(app).post('/api/notes').set('Authorization', `Bearer ${tokens.member}`).send({ boardId: board.id, title: 'Reconnect strategy', clientMutationId: mid() }).expect(201)).body.data.note;
  return { tokens, board, note };
}

describe('card embeds in live notes', () => {
  test('an embed written by one editor reaches the other, holding only the card id', async () => {
    const x = await team();
    const [a, b] = [editor(x.tokens.owner), editor(x.tokens.member)];
    await Promise.all([a.connect(), b.connect()]);
    await a.join(x.note.id);
    await b.join(x.note.id);
    a.writeEmbed('TND-142');
    expect(await a.settled()).toEqual([{ ok: true }]);
    expect(await until(() => b.embeds().length === 1)).toBe(true);
    expect(b.embeds()).toEqual([{ cardId: 'TND-142' }]);
    expect(b.doc.getXmlFragment(FRAGMENT).toString()).toBe(a.doc.getXmlFragment(FRAGMENT).toString());
    [a, b].forEach((c) => c.close());
  });

  test('it is stored, comes back on a fresh join (a Viewer too), and adds nothing about the card to search text', async () => {
    const x = await team();
    const a = editor(x.tokens.owner);
    await a.connect();
    await a.join(x.note.id);
    a.writeEmbed('TND-142');
    await a.settled();
    a.close();
    await flushNotes();
    const stored = await Note.findById(x.note.id);
    expect(stored.text).toBe('Related card:'); // no card title, id or other details
    expect(noteText(a.doc)).toBe('Related card:');
    const restored = new Y.Doc();
    Y.applyUpdate(restored, stored.state);
    expect(restored.getXmlFragment(FRAGMENT).toArray().map((n) => n.nodeName)).toEqual(['paragraph', 'cardEmbed']);

    resetNoteDocs(); // as after a restart: the next join reads MongoDB
    const [later, viewer] = [editor(x.tokens.member), editor(x.tokens.vera)];
    await Promise.all([later.connect(), viewer.connect()]);
    expect(await later.join(x.note.id)).toMatchObject({ canEdit: true });
    expect(await viewer.join(x.note.id)).toMatchObject({ canEdit: false });
    expect(later.embeds()).toEqual([{ cardId: 'TND-142' }]);
    expect(viewer.embeds()).toEqual([{ cardId: 'TND-142' }]);
    [later, viewer].forEach((c) => c.close());
  });
});
