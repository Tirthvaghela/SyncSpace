import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { REACTIONS } from '../../src/models/constants.js';
import { Board, Card, Comment, List, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { COMMENT_GONE } from '../../src/services/commentService.js';
import { REUSED } from '../../src/services/mutationRecords.js';
import { useTestDatabase } from '../setup/database.js';

// PUT /api/comments/:id/reactions, as the frontend's mock handles it (client/src/mocks/handlers/
// boards.js). Standalone test database: writes take the path without transactions.
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

const NO_PERMISSION = { success: false, message: "You don't have permission to do that." };
const BOARD_GONE = { success: false, message: 'This board does not exist or was removed.' };

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
const cid = () => { seq += 1; return `c_react_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let colour = 0;
const person = (first) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}${colour}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => (token ? call.set('Authorization', `Bearer ${token}`) : call);
const api = {
  create: (token, cardId, body) => authed(request(app).post(`/api/cards/${cardId}/comments`), token).send(body),
  edit: (token, id, body) => authed(request(app).patch(`/api/comments/${encodeURIComponent(id)}`), token).send(body),
  react: (token, id, body) => authed(request(app).put(`/api/comments/${encodeURIComponent(id)}/reactions`), token).send(body),
  list: (token, cardId) => authed(request(app).get(`/api/cards/${cardId}/comments`), token),
};
const id = (user) => String(user._id);
const boardVersion = async (board) => (await Board.findById(board._id)).version;

// Owner, a member and a Viewer (shared on the board) in one workspace, and an outsider. The
// member has written one comment.
async function team() {
  const [owner, member, viewer, outsider] = await Promise.all(['Tirth', 'Mimansa', 'Manish', 'Olivia'].map((first) => person(first)));
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [member, 'member'], [viewer, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  await Membership.create({ user: outsider._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: outsider._id }, { activeWorkspace: elsewhere._id });
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint', viewers: [viewer._id] });
  const todo = await List.create({ board: board._id, name: 'To do', position: 1 });
  const card = await Card.create({ board: board._id, list: todo._id, position: 1, title: 'Card' });
  const people = { owner, member, viewer, outsider };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  const commentId = cid();
  await api.create(tokens.member, card.displayId, { id: commentId, text: 'Ready for review', clientMutationId: mid() }).expect(200);
  return { ...people, board, card, tokens, commentId };
}
const react = (t, who, emoji, on = true, extra = {}) => api.react(t.tokens[who], t.commentId, { emoji, on, clientMutationId: mid(), ...extra });

describe('PUT /api/comments/:id/reactions', () => {
  test('anyone who may edit adds and removes their own reaction; grouped in the order offered', async () => {
    const t = await team();
    const before = await boardVersion(t.board);
    const first = (await react(t, 'owner', '🎉').expect(200)).body.data;
    expect(first.version).toBe(before + 1);
    expect(first.comment.reactions).toEqual([{ emoji: '🎉', userIds: [id(t.owner)] }]);
    await react(t, 'member', '🎉').expect(200);
    const both = (await react(t, 'member', '👍').expect(200)).body.data.comment;
    expect(both.reactions).toEqual([{ emoji: '👍', userIds: [id(t.member)] }, { emoji: '🎉', userIds: [id(t.owner), id(t.member)] }]);
    // Not an edit, and the text is untouched.
    expect([both.text, both.edited]).toEqual(['Ready for review', false]);
    const removed = (await react(t, 'owner', '🎉', false).expect(200)).body.data.comment;
    expect(removed.reactions).toEqual([{ emoji: '👍', userIds: [id(t.member)] }, { emoji: '🎉', userIds: [id(t.member)] }]);
    // The list shows the same, and nobody was notified of a reaction.
    expect((await api.list(t.tokens.viewer, t.card.displayId).expect(200)).body.data[0].reactions).toEqual(removed.reactions);
    expect(await Notification.countDocuments({ type: { $ne: 'comment' } })).toBe(0);
  });

  test('setting a state, not toggling: adding twice keeps one, removing what is not there is fine', async () => {
    const t = await team();
    await react(t, 'owner', '👀').expect(200);
    expect((await react(t, 'owner', '👀').expect(200)).body.data.comment.reactions).toEqual([{ emoji: '👀', userIds: [id(t.owner)] }]);
    expect((await react(t, 'owner', '🚀', false).expect(200)).body.data.comment.reactions).toEqual([{ emoji: '👀', userIds: [id(t.owner)] }]);
    expect((await Comment.findOne({ clientId: t.commentId })).reactions).toHaveLength(1);
  });

  test('every offered emoji is accepted', async () => {
    const t = await team();
    for (const emoji of REACTIONS) await react(t, 'owner', emoji).expect(200);
    expect((await api.list(t.tokens.owner, t.card.displayId)).body.data[0].reactions.map((r) => r.emoji)).toEqual(REACTIONS);
  });

  test('a Viewer may not react; an outsider gets the board\'s 404; signed out is 401', async () => {
    const t = await team();
    expect((await react(t, 'viewer', '👍').expect(403)).body).toEqual(NO_PERMISSION);
    expect((await react(t, 'outsider', '👍').expect(404)).body).toEqual(BOARD_GONE);
    await api.react(null, t.commentId, { emoji: '👍', on: true, clientMutationId: mid() }).expect(401);
    expect((await Comment.findOne({ clientId: t.commentId })).reactions).toHaveLength(0);
  });

  test.each([
    ['an emoji not offered', { emoji: '💩', on: true }, 'Choose one of the reactions offered.'],
    ['text instead of an emoji', { emoji: 'thumbs up', on: true }, 'Choose one of the reactions offered.'],
    ['no emoji', { on: true }, 'Choose one of the reactions offered.'],
    ['"on" that is not true or false', { emoji: '👍', on: 'yes' }, 'Say whether to add or remove the reaction.'],
    ['an unknown field', { emoji: '👍', on: true, user: 'someone' }, 'Unsupported field: user.'],
  ])('refuses %s', async (_, body, message) => {
    const t = await team();
    expect((await api.react(t.tokens.owner, t.commentId, { ...body, clientMutationId: mid() }).expect(400)).body).toEqual({ success: false, message });
  });

  test('an unknown comment is 404', async () => {
    const t = await team();
    expect((await api.react(t.tokens.owner, 'c_nope', { emoji: '👍', on: true, clientMutationId: mid() }).expect(404)).body).toEqual({ success: false, message: COMMENT_GONE });
  });

  test('a repeat gets the first answer and changes nothing; the same id with another body is refused', async () => {
    const t = await team();
    const body = { emoji: '❤️', on: true, clientMutationId: mid() };
    const first = (await api.react(t.tokens.owner, t.commentId, body).expect(200)).body;
    const version = await boardVersion(t.board);
    expect((await api.react(t.tokens.owner, t.commentId, body).expect(200)).body).toEqual(first);
    expect(await boardVersion(t.board)).toBe(version);
    expect((await api.react(t.tokens.owner, t.commentId, { ...body, on: false }).expect(409)).body).toEqual({ success: false, message: REUSED });
  });

  test('a reaction survives an edit, and an edit leaves the reactions alone', async () => {
    const t = await team();
    await react(t, 'owner', '👍').expect(200);
    const edited = (await api.edit(t.tokens.member, t.commentId, { text: 'Ready now', clientMutationId: mid() }).expect(200)).body.data.comment;
    expect([edited.text, edited.edited, edited.reactions]).toEqual(['Ready now', true, [{ emoji: '👍', userIds: [id(t.owner)] }]]);
  });

  test('a failure undoes only what the request changed', async () => {
    const t = await team();
    await react(t, 'member', '👍').expect(200);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await react(t, 'owner', '👍').expect(500);
    // The member's reaction stays; the owner's is gone again.
    expect((await Comment.findOne({ clientId: t.commentId })).reactions.map((r) => String(r.user))).toEqual([id(t.member)]);
    // Removing something that was not there, then failing, adds nothing back.
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    await react(t, 'owner', '🎉', false).expect(500);
    expect((await Comment.findOne({ clientId: t.commentId })).reactions).toHaveLength(1);
  });
});
