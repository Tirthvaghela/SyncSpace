import { jest } from '@jest/globals';
import request from 'supertest';
import * as Y from 'yjs';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { Board, Membership, Note, NoteSnapshot, NoteUpdate, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { acceptUpdate, FRAGMENT, openDoc, resetNoteDocs, saveDoc } from '../../src/services/noteDocs.js';
import { useTestDatabase } from '../setup/database.js';

// The notes REST API (src/services/noteService.js): a note follows its board's permissions.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(60_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_note_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });
afterEach(() => { resetNoteDocs(); });

const person = (first, n) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`, passwordHash, color: `var(--user-${n})`, verified: true,
});
const signIn = async (u) => (await request(app).post('/api/auth/login').send({ email: u.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const as = (token) => ({
  get: (path) => request(app).get(path).set('Authorization', `Bearer ${token}`),
  post: (path, body) => request(app).post(path).set('Authorization', `Bearer ${token}`).send(body),
  patch: (path, body) => request(app).patch(path).set('Authorization', `Bearer ${token}`).send(body),
  del: (path, body) => request(app).delete(path).set('Authorization', `Bearer ${token}`).send(body),
});
const err = (message) => ({ success: false, message });
const NO_PERMISSION = "You don't have permission to do that.";
const GONE = 'This note does not exist or was removed.';

// Tirth owns team-3 (Aadarsh admin, Mimansa and Priyanka members, Vera a Viewer shared on Sprint,
// Manish a Viewer shared on nothing); Ada owns another workspace.
async function team() {
  const [owner, admin, member, other, vera, manish, ada] = await Promise.all(['Tirth', 'Aadarsh', 'Mimansa', 'Priyanka', 'Vera', 'Manish', 'Ada'].map((f, i) => person(f, (i % 8) + 1)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [u, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [other, 'member'], [vera, 'viewer'], [manish, 'viewer']]) {
    await Membership.create({ user: u._id, workspace: workspace._id, role });
    await User.updateOne({ _id: u._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: ada._id });
  await Membership.create({ user: ada._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: ada._id }, { activeWorkspace: elsewhere._id });
  const t = Object.fromEntries(await Promise.all(Object.entries({ owner, admin, member, other, vera, manish, ada }).map(async ([k, u]) => [k, as(await signIn(u))])));
  const sprint = (await t.owner.post('/api/boards', { name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const hiring = (await t.owner.post('/api/boards', { name: 'Hiring', template: 'blank' }).expect(201)).body.data;
  await Board.updateOne({ _id: sprint.id }, { viewers: [vera._id] });
  const theirs = (await t.ada.post('/api/boards', { name: 'Theirs', template: 'blank' }).expect(201)).body.data;
  return { owner, admin, member, other, vera, manish, ada, workspace, elsewhere, t, sprint, hiring, theirs };
}
const create = (client, boardId, title = 'Retro notes') => client.post('/api/notes', { boardId, title, clientMutationId: mid() });

describe('creating', () => {
  test('owners, admins and members create notes on any board; the answer has only public fields', async () => {
    const x = await team();
    const res = await create(x.t.member, x.hiring.id, '  Sprint   retro ').expect(201);
    expect(res.body.data.note).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{24}$/), boardId: x.hiring.id, title: 'Sprint retro', excerpt: '',
      createdBy: String(x.member._id), updatedBy: String(x.member._id), createdAt: expect.any(String), updatedAt: expect.any(String), canEdit: true, canDelete: true,
    });
    await create(x.t.admin, x.sprint.id).expect(201);
    await create(x.t.owner, x.sprint.id).expect(201);
    expect(await Note.findById(res.body.data.note.id).lean()).toMatchObject({ workspace: x.workspace._id });
  });

  test('a Viewer cannot create, even on a board shared with them; another workspace\'s board is 404', async () => {
    const x = await team();
    expect((await create(x.t.vera, x.sprint.id)).body).toEqual(err(NO_PERMISSION));
    expect((await create(x.t.manish, x.hiring.id)).status).toBe(403);
    expect((await create(x.t.ada, x.sprint.id)).status).toBe(404);
    expect(await Note.countDocuments()).toBe(0);
  });

  test('the same clientMutationId twice makes one note and the same answer', async () => {
    const x = await team();
    const body = { boardId: x.sprint.id, title: 'Once', clientMutationId: mid() };
    const first = await x.t.member.post('/api/notes', body).expect(201);
    const again = await x.t.member.post('/api/notes', body).expect(201);
    expect(again.body).toEqual(first.body);
    expect(await Note.countDocuments()).toBe(1);
  });

  test.each([
    [{ boardId: undefined, title: 'x' }, 'This board does not exist or was removed.'],
    [{ boardId: 'nope', title: 'x' }, 'This board does not exist or was removed.'],
    [{ title: '' }, null],
    [{ title: 'x'.repeat(121) }, 'Give the note a title of up to 120 characters.'],
    [{ title: 'x', state: 'AAAA' }, null],
  ])('invalid body %p is 400', async (fields, message) => {
    const x = await team();
    const res = await x.t.member.post('/api/notes', { boardId: x.sprint.id, clientMutationId: mid(), ...fields });
    expect(res.status).toBe(400);
    if (message) expect(res.body.message).toBe(message);
  });
});

describe('reading', () => {
  async function notes() {
    const x = await team();
    const onSprint = (await create(x.t.member, x.sprint.id, 'Sprint note').expect(201)).body.data.note;
    const onHiring = (await create(x.t.member, x.hiring.id, 'Salary bands').expect(201)).body.data.note;
    const theirs = (await create(x.t.ada, x.theirs.id, 'Their note').expect(201)).body.data.note;
    return { ...x, onSprint, onHiring, theirs };
  }
  const titles = (res) => res.body.data.notes.map((n) => n.title).sort();

  test('members list every board\'s notes; a Viewer only shared boards\', read-only; another workspace none', async () => {
    const x = await notes();
    expect(titles(await x.t.other.get('/api/notes').expect(200))).toEqual(['Salary bands', 'Sprint note']);
    const vera = await x.t.vera.get('/api/notes').expect(200);
    expect(vera.body.data.notes).toEqual([expect.objectContaining({ title: 'Sprint note', canEdit: false, canDelete: false })]);
    expect(titles(await x.t.manish.get('/api/notes').expect(200))).toEqual([]);
    expect(titles(await x.t.ada.get('/api/notes').expect(200))).toEqual(['Their note']);
  });

  test('by board; a board one may not open is 404', async () => {
    const x = await notes();
    expect(titles(await x.t.other.get(`/api/notes?boardId=${x.hiring.id}`).expect(200))).toEqual(['Salary bands']);
    expect((await x.t.vera.get(`/api/notes?boardId=${x.hiring.id}`)).status).toBe(404);
    expect((await x.t.member.get(`/api/notes?boardId=${x.theirs.id}`)).status).toBe(404);
    expect((await x.t.member.get('/api/notes?boardId=x')).status).toBe(400);
    expect((await x.t.member.get('/api/notes?sort=x')).status).toBe(400);
  });

  test('one note: readers get it; a Viewer without the board 403; another workspace and unknown ids 404', async () => {
    const x = await notes();
    expect((await x.t.vera.get(`/api/notes/${x.onSprint.id}`).expect(200)).body.data.note).toMatchObject({ title: 'Sprint note', canEdit: false });
    expect((await x.t.vera.get(`/api/notes/${x.onHiring.id}`)).body).toEqual(err(NO_PERMISSION));
    expect((await x.t.ada.get(`/api/notes/${x.onSprint.id}`)).body).toEqual(err(GONE));
    expect((await x.t.member.get(`/api/notes/${x.theirs.id}`)).body).toEqual(err(GONE));
    expect((await x.t.member.get('/api/notes/abc')).body).toEqual(err(GONE));
    expect(JSON.stringify((await x.t.member.get(`/api/notes/${x.onSprint.id}`)).body)).not.toContain('state');
  });

  test('sharing revoked, or removed from the workspace: refused at once', async () => {
    const x = await notes();
    await x.t.vera.get(`/api/notes/${x.onSprint.id}`).expect(200);
    await x.t.owner.del(`/api/boards/${x.sprint.id}/viewers/${x.vera._id}`, { clientMutationId: mid() }).expect(200);
    expect((await x.t.vera.get(`/api/notes/${x.onSprint.id}`)).status).toBe(403);
    await x.t.owner.del(`/api/workspace/members/${x.other._id}`, { clientMutationId: mid() }).expect(200);
    expect((await x.t.other.get(`/api/notes/${x.onSprint.id}`)).body).toEqual(err('Join a workspace first.'));
    expect((await x.t.other.get('/api/notes')).status).toBe(403);
  });

  test('a note whose board was removed is gone', async () => {
    const x = await notes();
    await Board.deleteOne({ _id: x.hiring.id });
    expect((await x.t.member.get(`/api/notes/${x.onHiring.id}`)).body).toEqual(err(GONE));
    expect(titles(await x.t.member.get('/api/notes').expect(200))).toEqual(['Sprint note']);
  });
});

describe('changing', () => {
  test('editors rename; a Viewer cannot', async () => {
    const x = await team();
    const note = (await create(x.t.member, x.sprint.id).expect(201)).body.data.note;
    expect((await x.t.other.patch(`/api/notes/${note.id}`, { title: 'Renamed', clientMutationId: mid() }).expect(200)).body.data.note)
      .toMatchObject({ title: 'Renamed', updatedBy: String(x.other._id), canDelete: false });
    expect((await x.t.vera.patch(`/api/notes/${note.id}`, { title: 'No', clientMutationId: mid() })).status).toBe(403);
    expect((await Note.findById(note.id)).title).toBe('Renamed');
  });

  test('the creator, owners and admins delete; another member cannot; its edits and history go with it', async () => {
    const x = await team();
    const mine = (await create(x.t.member, x.sprint.id).expect(201)).body.data.note;
    const entry = await openDoc(mine.id);
    const doc = new Y.Doc();
    doc.getXmlFragment(FRAGMENT).insert(0, [new Y.XmlText('draft')]);
    await acceptUpdate(entry, Y.encodeStateAsUpdate(doc), x.member._id);
    await saveDoc(entry);
    await acceptUpdate(entry, Y.encodeStateAsUpdate(doc), x.member._id);
    expect(await NoteSnapshot.countDocuments()).toBe(1);
    expect((await x.t.other.del(`/api/notes/${mine.id}`, { clientMutationId: mid() })).body).toEqual(err(NO_PERMISSION));
    expect((await x.t.vera.del(`/api/notes/${mine.id}`, { clientMutationId: mid() })).status).toBe(403);
    await x.t.member.del(`/api/notes/${mine.id}`, { clientMutationId: mid() }).expect(200);
    expect([await Note.countDocuments(), await NoteUpdate.countDocuments(), await NoteSnapshot.countDocuments()]).toEqual([0, 0, 0]);
    expect((await x.t.member.get(`/api/notes/${mine.id}`)).status).toBe(404);
    const theirs = (await create(x.t.other, x.sprint.id).expect(201)).body.data.note;
    await x.t.admin.del(`/api/notes/${theirs.id}`, { clientMutationId: mid() }).expect(200);
  });

  test('history lists versions without their content; readers may see it, not restore it', async () => {
    const x = await team();
    const note = (await create(x.t.member, x.sprint.id).expect(201)).body.data.note;
    const entry = await openDoc(note.id);
    const doc = new Y.Doc();
    doc.getXmlFragment(FRAGMENT).insert(0, [new Y.XmlText('version one')]);
    await acceptUpdate(entry, Y.encodeStateAsUpdate(doc), x.member._id);
    await saveDoc(entry);
    const history = (await x.t.vera.get(`/api/notes/${note.id}/history`).expect(200)).body.data.snapshots;
    expect(history).toEqual([{ id: expect.any(String), title: 'Retro notes', excerpt: 'version one', createdAt: expect.any(String), createdBy: String(x.member._id), reason: 'auto' }]);
    expect((await x.t.vera.post(`/api/notes/${note.id}/history/${history[0].id}/restore`, { clientMutationId: mid() })).status).toBe(403);
    expect((await x.t.manish.get(`/api/notes/${note.id}/history`)).status).toBe(403);
    expect((await x.t.member.post(`/api/notes/${note.id}/history/${'a'.repeat(24)}/restore`, { clientMutationId: mid() })).body)
      .toEqual(err('This version of the note no longer exists.'));
    await x.t.member.post(`/api/notes/${note.id}/history/${history[0].id}/restore`, { clientMutationId: mid() }).expect(200);
  });
});
