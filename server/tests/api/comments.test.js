import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Card, Comment, List, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { COMMENT_GONE, COMMENT_ID_TAKEN, NOT_YOUR_COMMENT } from '../../src/services/commentService.js';
import { REUSED } from '../../src/services/mutationRecords.js';
import { useTestDatabase } from '../setup/database.js';

// The comment routes, as the frontend's mock handles them (client/src/mocks/handlers/boards.js:
// GET and POST /cards/:id/comments, PATCH and DELETE /comments/:id, mentions() and
// shared.js notify()). The test database is a standalone server, so writes take the path
// without transactions (commentTransactions.test.js covers the other one).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };
const CARD_GONE = { success: false, message: 'This card does not exist or was removed.' };
const GONE = { success: false, message: COMMENT_GONE };
const NOT_YOURS = { success: false, message: NOT_YOUR_COMMENT };
const TEXT = { success: false, message: 'Write a comment of up to 4000 characters.' };
const NO_WORKSPACE = { success: false, message: 'Join a workspace first.' };
const ENDED = { success: false, message: 'Your session has ended. Log in again.' };

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
const cid = () => { seq += 1; return `c_test_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${colour}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  list: (token, cardId) => authed(request(app).get(`/api/cards/${cardId}/comments`), token),
  create: (token, cardId, body) => authed(request(app).post(`/api/cards/${cardId}/comments`), token).send(body),
  edit: (token, id, body) => authed(request(app).patch(`/api/comments/${encodeURIComponent(id)}`), token).send(body),
  remove: (token, id, body) => authed(request(app).delete(`/api/comments/${encodeURIComponent(id)}`), token).send(body),
  board: (token, id) => authed(request(app).get(`/api/boards/${id}`), token),
  activity: (token, cardId) => authed(request(app).get(`/api/cards/${cardId}/activity`), token),
  prefs: (token, body) => authed(request(app).put('/api/notifications/preferences'), token).send(body),
};
const newComment = (overrides = {}) => ({ id: cid(), text: 'Looks good', reply: false, clientMutationId: mid(), ...overrides });
const id = (user) => String(user._id);
const boardVersion = async (board) => (await Board.findById(board._id)).version;
const notes = () => Notification.find().sort({ _id: 1 }).lean();
const summary = (items) => items.map((n) => [String(n.recipient), n.type, n.text]);

// Owner, admin, two members and a Viewer in one workspace (the Viewer is not shared on the
// board), and an outsider with a workspace of their own. The card is assigned to Priyanka.
async function team() {
  const [owner, admin, member, priyanka, viewer, outsider] = await Promise.all(
    ['Tirth', 'Aadarsh', 'Mimansa', 'Priyanka', 'Manish', 'Olivia'].map((first) => person(first)),
  );
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [priyanka, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  await Membership.create({ user: outsider._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: outsider._id }, { activeWorkspace: elsewhere._id });

  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const todo = await List.create({ board: board._id, name: 'To do', position: 1 });
  const card = await Card.create({ board: board._id, list: todo._id, position: 1, title: 'Card', assignees: [priyanka._id] });
  const people = { owner, admin, member, priyanka, viewer, outsider };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  return { ...people, workspace, elsewhere, board, todo, card, tokens };
}
const share = (t) => Board.updateOne({ _id: t.board._id }, { $addToSet: { viewers: t.viewer._id } });

// ---------------------------------------------------------------------------------------------

describe('GET /api/cards/:id/comments', () => {
  test('is an empty list for a card without comments', async () => {
    const t = await team();
    expect((await api.list(t.tokens.member, t.card.displayId).expect(200)).body).toEqual({ success: true, message: 'OK', data: [] });
  });

  test("lists the card's comments, oldest first, in the mock's shape and nothing more", async () => {
    const t = await team();
    const first = newComment({ text: 'First' });
    const second = newComment({ text: '@Mimansa second', reply: true });
    await api.create(t.tokens.owner, t.card.displayId, first).expect(200);
    await api.create(t.tokens.priyanka, t.card.displayId, second).expect(200);
    const other = await Card.create({ board: t.board._id, list: t.todo._id, position: 2, title: 'Other' });
    await api.create(t.tokens.owner, other.displayId, newComment({ text: 'Elsewhere' })).expect(200);

    const { body } = await api.list(t.tokens.member, t.card.displayId).expect(200);
    const stored = await Comment.find({ card: t.card._id }).sort({ createdAt: 1, _id: 1 });
    expect(body.data).toEqual([
      { id: first.id, cardId: t.card.displayId, authorId: id(t.owner), createdAt: stored[0].createdAt.toISOString(), text: 'First', reply: false, edited: false, reactions: [] },
      { id: second.id, cardId: t.card.displayId, authorId: id(t.priyanka), createdAt: stored[1].createdAt.toISOString(), text: '@Mimansa second', reply: true, edited: false, reactions: [] },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/_id|__v|clientId|editedAt|updatedAt|replyTo/);
  });

  test('owners, admins, members and a Viewer the board is shared with may read; others may not', async () => {
    const t = await team();
    await api.create(t.tokens.member, t.card.displayId, newComment()).expect(200);
    for (const who of ['owner', 'admin', 'member', 'priyanka']) expect((await api.list(t.tokens[who], t.card.displayId).expect(200)).body.data).toHaveLength(1);
    expect((await api.list(t.tokens.viewer, t.card.displayId).expect(403)).body).toEqual(NO_PERMISSION);
    await share(t);
    expect((await api.list(t.tokens.viewer, t.card.displayId).expect(200)).body.data).toHaveLength(1);
    // Another workspace's card is reported with the board's 404, as the mock's findCard does.
    expect((await api.list(t.tokens.outsider, t.card.displayId).expect(404)).body).toEqual(BOARD_GONE);
    // Someone removed from the workspace has no workspace any more.
    await Membership.deleteOne({ user: t.member._id });
    expect((await api.list(t.tokens.member, t.card.displayId).expect(403)).body).toEqual(NO_WORKSPACE);
  });

  test('an unknown, malformed or deleted card is 404; no session is 401; an unverified account may read', async () => {
    const t = await team();
    expect((await api.list(t.tokens.member, 'TND-999999').expect(404)).body).toEqual(CARD_GONE);
    expect((await api.list(t.tokens.member, 'not-a-card').expect(404)).body).toEqual(CARD_GONE);
    expect((await api.list(null, t.card.displayId).expect(401)).body).toEqual(ENDED);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    await api.list(t.tokens.member, t.card.displayId).expect(200);
    await Card.deleteOne({ _id: t.card._id });
    expect((await api.list(t.tokens.owner, t.card.displayId).expect(404)).body).toEqual(CARD_GONE);
  });
});

// ---------------------------------------------------------------------------------------------

describe('POST /api/cards/:id/comments', () => {
  test('adds the comment and answers { comment, mentioned, version }, raising the board version by one', async () => {
    const t = await team();
    const before = await boardVersion(t.board);
    const sent = newComment({ text: 'Ready for review' });
    const { body } = await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const stored = await Comment.findOne({ clientId: sent.id });
    expect(body).toEqual({
      success: true, message: 'OK',
      data: {
        comment: { id: sent.id, cardId: t.card.displayId, authorId: id(t.member), createdAt: stored.createdAt.toISOString(), text: 'Ready for review', reply: false, edited: false, reactions: [] },
        mentioned: [],
        version: before + 1,
      },
    });
    expect(await boardVersion(t.board)).toBe(before + 1);
    expect(String(stored.card)).toBe(String(t.card._id));
    // The card's comment count follows.
    const board = (await api.board(t.tokens.member, String(t.board._id)).expect(200)).body.data;
    expect(board.cards.find((c) => c.id === t.card.displayId).commentCount).toBe(1);
  });

  test("without an id, one is made the way the frontend makes them", async () => {
    const t = await team();
    const { comment } = (await api.create(t.tokens.member, t.card.displayId, { text: 'No id', clientMutationId: mid() }).expect(200)).body.data;
    expect(comment.id).toMatch(/^c_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await Comment.exists({ clientId: comment.id })).toBeTruthy();
  });

  test('an id of the database-id shape is kept, as the mock keeps any id: comments are found by their id only', async () => {
    const t = await team();
    const hex = 'a'.repeat(24);
    expect((await api.create(t.tokens.member, t.card.displayId, newComment({ id: hex })).expect(200)).body.data.comment.id).toBe(hex);
    await api.edit(t.tokens.member, hex, { text: 'Edited', clientMutationId: mid() }).expect(200);
  });

  test('reply is read as Boolean(reply), as in the mock', async () => {
    const t = await team();
    const reply = async (value) => (await api.create(t.tokens.member, t.card.displayId, newComment({ reply: value })).expect(200)).body.data.comment.reply;
    expect(await reply(true)).toBe(true);
    expect(await reply('yes')).toBe(true);
    expect(await reply(1)).toBe(true);
    expect(await reply(false)).toBe(false);
    expect(await reply(0)).toBe(false);
    expect(await reply(null)).toBe(false);
    const { reply: omitted, ...withoutReply } = newComment();
    expect((await api.create(t.tokens.member, t.card.displayId, withoutReply).expect(200)).body.data.comment.reply).toBe(false);
  });

  test('trims the text and keeps line breaks inside it; 1 to 4000 characters', async () => {
    const t = await team();
    const text = async (value) => (await api.create(t.tokens.member, t.card.displayId, newComment({ text: value })).expect(200)).body.data.comment.text;
    expect(await text('  spaced out \n')).toBe('spaced out');
    expect(await text('line one\nline two\n\n  indented')).toBe('line one\nline two\n\n  indented');
    expect(await text('x')).toBe('x');
    expect(await text(`  ${'y'.repeat(4000)}  `)).toBe('y'.repeat(4000));
    for (const bad of ['', '   \n\t ', 'z'.repeat(4001), 42, null, ['text'], { text: 'x' }]) {
      expect([bad, (await api.create(t.tokens.member, t.card.displayId, newComment({ text: bad })).expect(400)).body]).toEqual([bad, TEXT]);
    }
    const { text: omitted, ...withoutText } = newComment();
    expect((await api.create(t.tokens.member, t.card.displayId, withoutText).expect(400)).body).toEqual(TEXT);
    expect(await Comment.countDocuments()).toBe(4);
  });

  test('refuses malformed bodies with 400 and writes nothing', async () => {
    const t = await team();
    const before = await boardVersion(t.board);
    const refuse = async (body, message) => expect((await api.create(t.tokens.member, t.card.displayId, body).expect(400)).body).toEqual({ success: false, message });
    await refuse({ ...newComment(), mentioned: [] }, 'Unsupported field: mentioned.');
    await refuse({ ...newComment(), authorId: id(t.owner) }, 'Unsupported field: authorId.');
    await refuse({ ...newComment(), clientMutationId: undefined }, 'Every change needs a valid clientMutationId.');
    await refuse(newComment({ clientMutationId: 'has spaces' }), 'Every change needs a valid clientMutationId.');
    for (const bad of ['has spaces', 'x'.repeat(65), 'semi;colon', 7, true, '']) await refuse(newComment({ id: bad }), 'That comment id is not valid.');
    await refuse([newComment()], 'Check the form and try again.');
    expect(await Comment.countDocuments()).toBe(0);
    expect(await boardVersion(t.board)).toBe(before);
  });

  test('an id already used, on any card and by anyone, is 409 and writes nothing', async () => {
    const t = await team();
    const sent = newComment();
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const other = await Card.create({ board: t.board._id, list: t.todo._id, position: 2, title: 'Other' });
    const before = await boardVersion(t.board);
    const notesBefore = await Notification.countDocuments();
    const clash = { success: false, message: COMMENT_ID_TAKEN };
    expect((await api.create(t.tokens.owner, other.displayId, newComment({ id: sent.id, text: 'Mine' })).expect(409)).body).toEqual(clash);
    expect((await api.create(t.tokens.member, t.card.displayId, newComment({ id: sent.id })).expect(409)).body).toEqual(clash);
    expect(await Comment.countDocuments()).toBe(1);
    expect(await boardVersion(t.board)).toBe(before);
    expect(await Notification.countDocuments()).toBe(notesBefore);
    // The refused requests' mutation ids are free again.
    expect(await MutationRecord.countDocuments()).toBe(1);
  });

  test('owners, admins and members may comment; Viewers, outsiders and people without a workspace may not', async () => {
    const t = await team();
    for (const who of ['owner', 'admin', 'member']) await api.create(t.tokens[who], t.card.displayId, newComment()).expect(200);
    const before = await boardVersion(t.board);
    expect((await api.create(t.tokens.viewer, t.card.displayId, newComment()).expect(403)).body).toEqual(NO_PERMISSION);
    await share(t);
    expect((await api.create(t.tokens.viewer, t.card.displayId, newComment()).expect(403)).body).toEqual(NO_PERMISSION);
    expect((await api.create(t.tokens.outsider, t.card.displayId, newComment()).expect(404)).body).toEqual(BOARD_GONE);
    expect((await api.create(t.tokens.member, 'TND-999999', newComment()).expect(404)).body).toEqual(CARD_GONE);
    expect((await api.create(t.tokens.member, 'nonsense', newComment()).expect(404)).body).toEqual(CARD_GONE);
    await Membership.deleteOne({ user: t.admin._id });
    expect((await api.create(t.tokens.admin, t.card.displayId, newComment()).expect(403)).body).toEqual(NO_WORKSPACE);
    expect(await Comment.countDocuments()).toBe(3);
    expect(await boardVersion(t.board)).toBe(before);
  });

  test('needs a session (401) and a verified account (403)', async () => {
    const t = await team();
    expect((await api.create(null, t.card.displayId, newComment()).expect(401)).body).toEqual(ENDED);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    expect((await api.create(t.tokens.member, t.card.displayId, newComment()).expect(403)).body)
      .toEqual({ success: false, message: 'Verify your email before continuing.', data: { unverified: true } });
    expect(await Comment.countDocuments()).toBe(0);
  });

  test('logs "commented on TND-n" for the card, by the author', async () => {
    const t = await team();
    await api.create(t.tokens.member, t.card.displayId, newComment()).expect(200);
    const { body } = await api.activity(t.tokens.owner, t.card.displayId).expect(200);
    expect(body.data.map((a) => [a.userId, a.cardId, a.text])).toEqual([[id(t.member), t.card.displayId, `commented on ${t.card.displayId}`]]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('mentions and notifications on a new comment', () => {
  test('a mention notifies that person "mentioned you in", quoting the comment, and is listed in mentioned', async () => {
    const t = await team();
    const sent = newComment({ text: 'Can you check this, @Mimansa?' });
    const { body } = await api.create(t.tokens.owner, t.card.displayId, sent).expect(200);
    expect(body.data.mentioned).toEqual([id(t.member)]);
    const inbox = (await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens.member}`).expect(200)).body.data;
    expect(inbox).toEqual([{
      id: expect.any(String), userId: id(t.member), type: 'mention', actorId: id(t.owner), boardId: String(t.board._id), cardId: t.card.displayId,
      text: 'mentioned you in', quote: 'Can you check this, @Mimansa?', createdAt: expect.any(String), read: false,
    }]);
  });

  test('matching is case-sensitive, on the whole word after @, and a name written twice counts once', async () => {
    const t = await team();
    const mentioned = async (text) => (await api.create(t.tokens.owner, t.card.displayId, newComment({ text })).expect(200)).body.data.mentioned;
    expect(await mentioned('@mimansa and @MIMANSA')).toEqual([]);
    expect(await mentioned('@Mimansas or @Mim')).toEqual([]);
    expect(await mentioned('@Mimansa, @Mimansa!')).toEqual([id(t.member)]);
    expect(await mentioned('cc:@Mimansa')).toEqual([id(t.member)]); // the mock's /@(\w+)/ has no word boundary before @
    expect(await mentioned('@Mimansa @Aadarsh')).toEqual([id(t.admin), id(t.member)].sort());
    expect((await Notification.find({ type: 'mention', recipient: t.member._id })).length).toBe(3);
  });

  test('everyone who may open the board and has that first name is mentioned', async () => {
    const t = await team();
    const twin = await person('Mimansa');
    await Membership.create({ user: twin._id, workspace: t.workspace._id, role: 'admin' });
    await User.updateOne({ _id: twin._id }, { activeWorkspace: t.workspace._id });
    const { body } = await api.create(t.tokens.owner, t.card.displayId, newComment({ text: 'Hi @Mimansa' })).expect(200);
    expect(body.data.mentioned).toEqual([id(t.member), id(twin)]);
    expect(summary(await notes()).filter(([, type]) => type === 'mention')).toEqual([[id(t.member), 'mention', 'mentioned you in'], [id(twin), 'mention', 'mentioned you in']]);
  });

  test('never the author, nobody outside the workspace, and a Viewer only when the board is shared with them', async () => {
    const t = await team();
    const sameName = await person('Mimansa'); // in no workspace at all
    const text = '@Tirth @Olivia @Manish @Mimansa';
    expect(sameName).toBeTruthy();
    let { body } = await api.create(t.tokens.owner, t.card.displayId, newComment({ text })).expect(200);
    expect(body.data.mentioned).toEqual([id(t.member)]);
    await share(t);
    ({ body } = await api.create(t.tokens.owner, t.card.displayId, newComment({ text })).expect(200));
    expect(body.data.mentioned).toEqual([id(t.member), id(t.viewer)].sort());
    expect(await Notification.countDocuments({ recipient: { $in: [t.owner._id, t.outsider._id, sameName._id] } })).toBe(0);
  });

  test('someone with in-app mentions off is still listed in mentioned, but not notified', async () => {
    const t = await team();
    await api.prefs(t.tokens.member, { mention: { inApp: false, email: true }, assignment: { inApp: true, email: true }, due: { inApp: true }, comment: { inApp: true }, role: { inApp: true } }).expect(200);
    const { body } = await api.create(t.tokens.owner, t.card.displayId, newComment({ text: '@Mimansa @Aadarsh' })).expect(200);
    expect(body.data.mentioned).toEqual([id(t.admin), id(t.member)].sort());
    expect(summary(await Notification.find({ type: 'mention' }).lean())).toEqual([[id(t.admin), 'mention', 'mentioned you in']]);
  });

  test('assignees who were not mentioned are notified "commented on", or "replied in" for a reply', async () => {
    const t = await team();
    await api.create(t.tokens.owner, t.card.displayId, newComment({ text: 'Status?' })).expect(200);
    await api.create(t.tokens.owner, t.card.displayId, newComment({ text: 'Following up', reply: true })).expect(200);
    const inbox = (await request(app).get('/api/notifications').set('Authorization', `Bearer ${t.tokens.priyanka}`).expect(200)).body.data;
    expect(inbox.map((n) => [n.type, n.text, n.quote, n.actorId, n.cardId])).toEqual([
      ['comment', 'replied in', 'Following up', id(t.owner), t.card.displayId],
      ['comment', 'commented on', 'Status?', id(t.owner), t.card.displayId],
    ]);
  });

  test('a mentioned assignee gets the mention only, never both', async () => {
    const t = await team();
    const { body } = await api.create(t.tokens.owner, t.card.displayId, newComment({ text: '@Priyanka look' })).expect(200);
    expect(body.data.mentioned).toEqual([id(t.priyanka)]);
    expect(summary(await notes())).toEqual([[id(t.priyanka), 'mention', 'mentioned you in']]);
    // With mentions off, a mentioned assignee gets nothing at all, as in the mock.
    await api.prefs(t.tokens.priyanka, { mention: { inApp: false }, comment: { inApp: true } }).expect(200);
    await api.create(t.tokens.owner, t.card.displayId, newComment({ text: '@Priyanka again' })).expect(200);
    expect(await Notification.countDocuments({ recipient: t.priyanka._id })).toBe(1);
  });

  test('assignee notifications follow the comment preference, skip the author, and need board access', async () => {
    const t = await team();
    await Card.updateOne({ _id: t.card._id }, { assignees: [t.priyanka._id, t.owner._id, t.viewer._id, t.member._id] });
    await api.prefs(t.tokens.member, { comment: { inApp: false } }).expect(200);
    await api.create(t.tokens.owner, t.card.displayId, newComment({ text: 'Update' })).expect(200);
    // Owner wrote it; Mimansa turned comments off; the Viewer cannot open the board.
    expect(summary(await notes())).toEqual([[id(t.priyanka), 'comment', 'commented on']]);
    await share(t);
    await api.create(t.tokens.owner, t.card.displayId, newComment({ text: 'Update 2' })).expect(200);
    expect(summary(await notes()).slice(1)).toEqual([[id(t.priyanka), 'comment', 'commented on'], [id(t.viewer), 'comment', 'commented on']]);
  });

  test('mentions are notified before assignees, in one step with the comment', async () => {
    const t = await team();
    await api.create(t.tokens.owner, t.card.displayId, newComment({ text: '@Aadarsh fyi' })).expect(200);
    expect(summary(await notes())).toEqual([[id(t.admin), 'mention', 'mentioned you in'], [id(t.priyanka), 'comment', 'commented on']]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('PATCH /api/comments/:id', () => {
  async function withComment(t, who = 'member', text = 'Original @Aadarsh') {
    const sent = newComment({ text });
    await api.create(t.tokens[who], t.card.displayId, sent).expect(200);
    return sent.id;
  }

  test('the author replaces the text: edited, the board version raised by one, { comment, mentioned, version }', async () => {
    const t = await team();
    const commentId = await withComment(t);
    const before = await boardVersion(t.board);
    const { body } = await api.edit(t.tokens.member, commentId, { text: '  Rewritten  ', clientMutationId: mid() }).expect(200);
    const stored = await Comment.findOne({ clientId: commentId });
    expect(body.data).toEqual({
      comment: { id: commentId, cardId: t.card.displayId, authorId: id(t.member), createdAt: stored.createdAt.toISOString(), text: 'Rewritten', reply: false, edited: true, reactions: [] },
      mentioned: [],
      version: before + 1,
    });
    expect((await api.list(t.tokens.owner, t.card.displayId)).body.data[0]).toEqual(body.data.comment);
  });

  test('the same text again still counts as an edit, as in the mock', async () => {
    const t = await team();
    const commentId = await withComment(t, 'member', 'Same');
    const before = await boardVersion(t.board);
    const { body } = await api.edit(t.tokens.member, commentId, { text: 'Same', clientMutationId: mid() }).expect(200);
    expect(body.data.comment.edited).toBe(true);
    expect(body.data.version).toBe(before + 1);
  });

  test('notifies only people newly mentioned; no assignee notification and no activity', async () => {
    const t = await team();
    const commentId = await withComment(t, 'member', 'Original @Aadarsh');
    const notesBefore = await Notification.countDocuments();
    const logsBefore = await ActivityLog.countDocuments();
    const { body } = await api.edit(t.tokens.member, commentId, { text: '@Aadarsh and now @Tirth and @Mimansa', clientMutationId: mid() }).expect(200);
    expect(body.data.mentioned).toEqual([id(t.owner)]); // Aadarsh was already mentioned; Mimansa is the author
    const added = (await notes()).slice(notesBefore);
    expect(added.map((n) => [String(n.recipient), n.type, n.text, n.quote])).toEqual([[id(t.owner), 'mention', 'mentioned you in', '@Aadarsh and now @Tirth and @Mimansa']]);
    expect(await ActivityLog.countDocuments()).toBe(logsBefore);
    // Removing a mention and adding it back is a new mention, compared with the text just before.
    await api.edit(t.tokens.member, commentId, { text: 'nobody', clientMutationId: mid() }).expect(200);
    expect((await api.edit(t.tokens.member, commentId, { text: '@Aadarsh', clientMutationId: mid() }).expect(200)).body.data.mentioned).toEqual([id(t.admin)]);
  });

  test('a newly mentioned person with mentions off is listed but not notified', async () => {
    const t = await team();
    const commentId = await withComment(t, 'member', 'Plain');
    await api.prefs(t.tokens.owner, { mention: { inApp: false } }).expect(200);
    const before = await Notification.countDocuments();
    expect((await api.edit(t.tokens.member, commentId, { text: '@Tirth', clientMutationId: mid() }).expect(200)).body.data.mentioned).toEqual([id(t.owner)]);
    expect(await Notification.countDocuments()).toBe(before);
  });

  test("owners and admins cannot edit someone else's comment (403), and nothing changes", async () => {
    const t = await team();
    const commentId = await withComment(t);
    const before = await boardVersion(t.board);
    for (const who of ['owner', 'admin', 'priyanka']) {
      expect((await api.edit(t.tokens[who], commentId, { text: 'Hijacked', clientMutationId: mid() }).expect(403)).body).toEqual(NOT_YOURS);
    }
    expect((await Comment.findOne({ clientId: commentId })).text).toBe('Original @Aadarsh');
    expect(await boardVersion(t.board)).toBe(before);
  });

  test('an author who became a Viewer may no longer edit (the role is checked first)', async () => {
    const t = await team();
    const commentId = await withComment(t);
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    expect((await api.edit(t.tokens.member, commentId, { text: 'x', clientMutationId: mid() }).expect(403)).body).toEqual(NO_PERMISSION);
    await Board.updateOne({ _id: t.board._id }, { viewers: [t.member._id] });
    expect((await api.edit(t.tokens.member, commentId, { text: 'x', clientMutationId: mid() }).expect(403)).body).toEqual(NO_PERMISSION);
  });

  test('unknown, malformed and other-workspace comments; bad bodies; sessions', async () => {
    const t = await team();
    const commentId = await withComment(t);
    expect((await api.edit(t.tokens.member, 'c_unknown', { text: 'x', clientMutationId: mid() }).expect(404)).body).toEqual(GONE);
    expect((await api.edit(t.tokens.member, 'bad id!', { text: 'x', clientMutationId: mid() }).expect(404)).body).toEqual(GONE);
    expect((await api.edit(t.tokens.outsider, commentId, { text: 'x', clientMutationId: mid() }).expect(404)).body).toEqual(BOARD_GONE);
    expect((await api.edit(t.tokens.member, commentId, { text: '   ', clientMutationId: mid() }).expect(400)).body).toEqual(TEXT);
    expect((await api.edit(t.tokens.member, commentId, { text: 'z'.repeat(4001), clientMutationId: mid() }).expect(400)).body).toEqual(TEXT);
    expect((await api.edit(t.tokens.member, commentId, { text: 'x', reply: true, clientMutationId: mid() }).expect(400)).body.message).toBe('Unsupported field: reply.');
    expect((await api.edit(t.tokens.member, commentId, { text: 'x' }).expect(400)).body.message).toBe('Every change needs a valid clientMutationId.');
    expect((await api.edit(null, commentId, { text: 'x', clientMutationId: mid() }).expect(401)).body).toEqual(ENDED);
    await User.updateOne({ _id: t.member._id }, { verified: false });
    await api.edit(t.tokens.member, commentId, { text: 'x', clientMutationId: mid() }).expect(403);
    expect((await Comment.findOne({ clientId: commentId })).text).toBe('Original @Aadarsh');
  });
});

// ---------------------------------------------------------------------------------------------

describe('DELETE /api/comments/:id', () => {
  test('the author deletes it: { version }, gone from the list and the count, no activity, earlier notifications kept', async () => {
    const t = await team();
    const sent = newComment({ text: '@Aadarsh bye' });
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const before = await boardVersion(t.board);
    const logs = await ActivityLog.countDocuments();
    const notesBefore = await Notification.countDocuments();
    expect((await api.remove(t.tokens.member, sent.id, { clientMutationId: mid() }).expect(200)).body).toEqual({ success: true, message: 'OK', data: { version: before + 1 } });
    expect(await Comment.exists({ clientId: sent.id })).toBeNull();
    expect((await api.list(t.tokens.member, t.card.displayId)).body.data).toEqual([]);
    const board = (await api.board(t.tokens.member, String(t.board._id))).body.data;
    expect(board.cards.find((c) => c.id === t.card.displayId).commentCount).toBe(0);
    expect(await ActivityLog.countDocuments()).toBe(logs);
    expect(await Notification.countDocuments()).toBe(notesBefore);
  });

  test("owners and admins cannot delete someone else's comment (403)", async () => {
    const t = await team();
    const sent = newComment();
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    for (const who of ['owner', 'admin']) expect((await api.remove(t.tokens[who], sent.id, { clientMutationId: mid() }).expect(403)).body).toEqual(NOT_YOURS);
    expect((await api.remove(t.tokens.outsider, sent.id, { clientMutationId: mid() }).expect(404)).body).toEqual(BOARD_GONE);
    await share(t);
    expect((await api.remove(t.tokens.viewer, sent.id, { clientMutationId: mid() }).expect(403)).body).toEqual(NO_PERMISSION);
    expect(await Comment.exists({ clientId: sent.id })).toBeTruthy();
  });

  test('an unknown comment is 404; bad bodies are 400; sessions as for every write', async () => {
    const t = await team();
    expect((await api.remove(t.tokens.member, 'c_nothing', { clientMutationId: mid() }).expect(404)).body).toEqual(GONE);
    expect((await api.remove(t.tokens.member, 'c_nothing', {}).expect(400)).body.message).toBe('Every change needs a valid clientMutationId.');
    expect((await api.remove(t.tokens.member, 'c_nothing', { clientMutationId: mid(), why: 1 }).expect(400)).body.message).toBe('Unsupported field: why.');
    expect((await api.remove(null, 'c_nothing', { clientMutationId: mid() }).expect(401)).body).toEqual(ENDED);
  });

  test("deleting the card deletes its comments", async () => {
    const t = await team();
    await api.create(t.tokens.member, t.card.displayId, newComment()).expect(200);
    await authed(request(app).delete(`/api/cards/${t.card.displayId}`), t.tokens.owner).send({ clientMutationId: mid() }).expect(200);
    expect(await Comment.countDocuments()).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe('repeats (clientMutationId)', () => {
  test('a repeated create gets the original answer and writes nothing again; a different body is 409', async () => {
    const t = await team();
    const sent = newComment({ text: '@Aadarsh once' });
    const first = (await api.create(t.tokens.member, t.card.displayId, sent).expect(200)).body;
    const version = await boardVersion(t.board);
    expect((await api.create(t.tokens.member, t.card.displayId, sent).expect(200)).body).toEqual(first);
    expect(await Comment.countDocuments()).toBe(1);
    expect(await Notification.countDocuments()).toBe(2); // the mention and Priyanka's
    expect(await ActivityLog.countDocuments()).toBe(1);
    expect(await boardVersion(t.board)).toBe(version);
    expect((await api.create(t.tokens.member, t.card.displayId, { ...sent, text: 'changed' }).expect(409)).body).toEqual({ success: false, message: REUSED });
  });

  test('a create without an id, repeated, gets the comment made the first time', async () => {
    const t = await team();
    const sent = { text: 'No id', clientMutationId: mid() };
    const first = (await api.create(t.tokens.member, t.card.displayId, sent).expect(200)).body.data;
    expect((await api.create(t.tokens.member, t.card.displayId, sent).expect(200)).body.data).toEqual(first);
    expect(await Comment.countDocuments()).toBe(1);
  });

  test('a repeated create after its card was deleted still gets the original answer; a new one is 404', async () => {
    const t = await team();
    const sent = newComment();
    const first = (await api.create(t.tokens.member, t.card.displayId, sent).expect(200)).body;
    await authed(request(app).delete(`/api/cards/${t.card.displayId}`), t.tokens.owner).send({ clientMutationId: mid() }).expect(200);
    expect((await api.create(t.tokens.member, t.card.displayId, sent).expect(200)).body).toEqual(first);
    expect((await api.create(t.tokens.member, t.card.displayId, newComment()).expect(404)).body).toEqual(CARD_GONE);
  });

  test('a repeated edit gets the original answer and notifies nobody again', async () => {
    const t = await team();
    const sent = newComment({ text: 'Plain' });
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const edit = { text: '@Tirth now', clientMutationId: mid() };
    const first = (await api.edit(t.tokens.member, sent.id, edit).expect(200)).body;
    const version = await boardVersion(t.board);
    const count = await Notification.countDocuments();
    expect((await api.edit(t.tokens.member, sent.id, edit).expect(200)).body).toEqual(first);
    expect(await Notification.countDocuments()).toBe(count);
    expect(await boardVersion(t.board)).toBe(version);
  });

  test('a repeated delete gets the original answer, even though the comment is gone, while access lasts', async () => {
    const t = await team();
    const sent = newComment();
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const del = { clientMutationId: mid() };
    const first = (await api.remove(t.tokens.member, sent.id, del).expect(200)).body;
    const version = await boardVersion(t.board);
    expect((await api.remove(t.tokens.member, sent.id, del).expect(200)).body).toEqual(first);
    expect(await boardVersion(t.board)).toBe(version);
    expect((await api.remove(t.tokens.member, sent.id, { clientMutationId: mid() }).expect(404)).body).toEqual(GONE);
    // Access is checked again before answering.
    await Membership.updateOne({ user: t.member._id }, { role: 'viewer' });
    expect((await api.remove(t.tokens.member, sent.id, del).expect(403)).body).toEqual(NO_PERMISSION);
  });

  test('simultaneous identical creates make one comment; different ones each raise the version once', async () => {
    const t = await team();
    const sent = newComment({ text: '@Aadarsh hi' });
    const before = await boardVersion(t.board);
    const answers = await Promise.all([1, 2, 3].map(() => api.create(t.tokens.member, t.card.displayId, sent)));
    expect(answers.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(new Set(answers.map((r) => JSON.stringify(r.body))).size).toBe(1);
    expect(await Comment.countDocuments()).toBe(1);
    expect(await Notification.countDocuments({ type: 'mention' })).toBe(1);
    await Promise.all([1, 2, 3].map(() => api.create(t.tokens.member, t.card.displayId, newComment()).expect(200)));
    expect(await Comment.countDocuments()).toBe(4);
    expect(await boardVersion(t.board)).toBe(before + 4);
  });

  test('the same new id sent at the same moment by two requests: one comment, the other 409', async () => {
    const t = await team();
    const commentId = cid();
    const answers = await Promise.all(['member', 'owner'].map((who) => api.create(t.tokens[who], t.card.displayId, newComment({ id: commentId }))));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(answers.find((r) => r.status === 409).body).toEqual({ success: false, message: COMMENT_ID_TAKEN });
    expect(await Comment.countDocuments()).toBe(1);
  });

  test('simultaneous edits of one comment both succeed, one after the other', async () => {
    const t = await team();
    const sent = newComment({ text: 'Start' });
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const before = await boardVersion(t.board);
    const answers = await Promise.all(['One', 'Two'].map((text) => api.edit(t.tokens.member, sent.id, { text, clientMutationId: mid() }).expect(200)));
    expect(await boardVersion(t.board)).toBe(before + 2);
    expect(['One', 'Two']).toContain((await Comment.findOne({ clientId: sent.id })).text);
    expect(answers.map((r) => r.body.data.version).sort()).toEqual([before + 1, before + 2]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('a failed write leaves nothing behind (standalone: undone by hand)', () => {
  const failing = (model, method) => jest.spyOn(model, method).mockRejectedValueOnce(new Error('disk full'));

  test.each([
    ['the notifications', () => failing(Notification, 'insertMany')],
    ['the activity entry', () => failing(ActivityLog, 'insertMany')],
    ['the repeat record', () => failing(MutationRecord, 'updateOne')],
  ])('create: %s fails → 500; no comment, activity or notification remains; a retry works', async (_, fail) => {
    const t = await team();
    const sent = newComment({ text: '@Aadarsh check' });
    fail();
    expect((await api.create(t.tokens.member, t.card.displayId, sent).expect(500)).body).toEqual({ success: false, message: 'Internal server error', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(await Comment.countDocuments()).toBe(0);
    expect(await ActivityLog.countDocuments()).toBe(0);
    expect(await Notification.countDocuments()).toBe(0);
    expect(await MutationRecord.countDocuments()).toBe(0);
    jest.restoreAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    expect(await Comment.countDocuments()).toBe(1);
    expect(await Notification.countDocuments()).toBe(2);
  });

  test('create: a card deleted at the same moment is seen, and the comment is removed again (404)', async () => {
    const t = await team();
    const create = Comment.create.bind(Comment);
    jest.spyOn(Comment, 'create').mockImplementationOnce(async (...args) => {
      await Card.deleteOne({ _id: t.card._id }); // the card goes just before the comment is saved
      return create(...args);
    });
    expect((await api.create(t.tokens.member, t.card.displayId, newComment()).expect(404)).body).toEqual(CARD_GONE);
    expect(await Comment.countDocuments()).toBe(0);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('edit: a failure puts the text and edited state back, and removes the new mention', async () => {
    const t = await team();
    const sent = newComment({ text: 'Before' });
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const notesBefore = await Notification.countDocuments();
    failing(MutationRecord, 'updateOne');
    await api.edit(t.tokens.member, sent.id, { text: '@Tirth after', clientMutationId: mid() }).expect(500);
    const stored = await Comment.findOne({ clientId: sent.id });
    expect([stored.text, stored.editedAt, stored.__v]).toEqual(['Before', null, 0]);
    expect(await Notification.countDocuments()).toBe(notesBefore);
  });

  test('edit: the undo never overwrites a later edit', async () => {
    const t = await team();
    const sent = newComment({ text: 'Before' });
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    jest.spyOn(MutationRecord, 'updateOne').mockImplementationOnce(async () => {
      await Comment.updateOne({ clientId: sent.id }, { $set: { text: 'Later' }, $inc: { __v: 1 } });
      throw new Error('disk full');
    });
    await api.edit(t.tokens.member, sent.id, { text: 'Failed', clientMutationId: mid() }).expect(500);
    expect((await Comment.findOne({ clientId: sent.id })).text).toBe('Later');
  });

  test('delete: a failure puts the comment back exactly as it was', async () => {
    const t = await team();
    const sent = newComment({ text: 'Keep me' });
    await api.create(t.tokens.member, t.card.displayId, sent).expect(200);
    const before = await Comment.findOne({ clientId: sent.id }).lean();
    failing(MutationRecord, 'updateOne');
    await api.remove(t.tokens.member, sent.id, { clientMutationId: mid() }).expect(500);
    expect(await Comment.findOne({ clientId: sent.id }).lean()).toEqual(before);
    expect(await MutationRecord.countDocuments({ body: null })).toBe(0);
  });
});
