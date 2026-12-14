import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { MAX_CARDS_PER_BOARD, MAX_COMMENTS_PER_CARD } from '../../src/models/constants.js';
import { Board, Card, Comment, List, Membership, User, Workspace } from '../../src/models/index.js';
import { MY_TASKS_PAGE } from '../../src/services/boardService.js';
import { BOARD_FULL } from '../../src/services/cardService.js';
import { COMMENTS_FULL } from '../../src/services/commentService.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';

// The size limits on lists the API returns whole: cards on a board and comments on a card are
// capped when they are created (so reading never leaves anything out), and My Tasks is paged
// with a server-chosen page size and a cursor (`{ items, next }`).
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(120_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_limits_${seq}`; };
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });

async function setup() {
  const owner = await User.create({ name: 'Olivia Test', firstName: 'Olivia', initials: 'OT', email: 'olivia@team3.dev', passwordHash, color: 'var(--user-1)', verified: true });
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  const board = await Board.create({ workspace: workspace._id, name: 'Sprint' });
  const list = await List.create({ board: board._id, name: 'To do', position: 1 });
  const token = (await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  return { owner, workspace, board, list, token };
}
const as = (call, token) => call.set('Authorization', `Bearer ${token}`);
let numbers = 0;
const seedCards = (t, count, extra = {}) => Card.insertMany(Array.from({ length: count }, (_, i) => {
  numbers += 1;
  return { displayId: `TND-${900000 + numbers}`, board: t.board._id, workspace: t.workspace._id, list: t.list._id, position: i + 1, title: `Card ${numbers}`, ...extra };
}));
const addCard = (t, title = 'One more') => as(request(app).post(`/api/boards/${t.board._id}/cards`), t.token).send({ listId: String(t.list._id), title, position: 100000, clientMutationId: mid() });

describe('cards on a board', () => {
  test(`up to ${MAX_CARDS_PER_BOARD} can be created; the next is refused; reading the board returns every one`, async () => {
    expect(MAX_CARDS_PER_BOARD).toBe(1000);
    const t = await setup();
    await seedCards(t, MAX_CARDS_PER_BOARD - 1);
    await addCard(t, 'The last one').expect(201);
    const refused = await addCard(t, 'Too many').expect(409);
    expect(refused.body).toEqual({ success: false, message: BOARD_FULL });
    expect(await Card.countDocuments({ board: t.board._id })).toBe(MAX_CARDS_PER_BOARD);
    const { body } = await as(request(app).get(`/api/boards/${t.board._id}`), t.token).expect(200);
    expect(body.data.cards).toHaveLength(MAX_CARDS_PER_BOARD);
    expect(body.data.cards.map((c) => c.title)).toContain('The last one');
    expect(body.data.cards.map((c) => c.title)).not.toContain('Too many');
  });

  test('the limit is per board: another board still takes cards', async () => {
    const t = await setup();
    await seedCards(t, MAX_CARDS_PER_BOARD);
    await addCard(t).expect(409);
    const other = await Board.create({ workspace: t.workspace._id, name: 'Other' });
    const otherList = await List.create({ board: other._id, name: 'To do', position: 1 });
    await as(request(app).post(`/api/boards/${other._id}/cards`), t.token).send({ listId: String(otherList._id), title: 'Fine', position: 1, clientMutationId: mid() }).expect(201);
  });
});

describe('comments on a card', () => {
  test(`up to ${MAX_COMMENTS_PER_CARD} can be added; the next is refused; reading returns every one`, async () => {
    expect(MAX_COMMENTS_PER_CARD).toBe(500);
    const t = await setup();
    const [card] = await seedCards(t, 1);
    await Comment.insertMany(Array.from({ length: MAX_COMMENTS_PER_CARD - 1 }, (_, i) => ({
      clientId: `c_seed_${i}`, card: card._id, board: t.board._id, workspace: t.workspace._id, author: t.owner._id, text: `Comment ${i}`,
    })));
    const add = (text) => as(request(app).post(`/api/cards/${card.displayId}/comments`), t.token).send({ text, clientMutationId: mid() });
    await add('The last one').expect(200);
    const refused = await add('Too many').expect(409);
    expect(refused.body).toEqual({ success: false, message: COMMENTS_FULL });
    const { body } = await as(request(app).get(`/api/cards/${card.displayId}/comments`), t.token).expect(200);
    expect(body.data).toHaveLength(MAX_COMMENTS_PER_CARD);
    expect(body.data.at(-1).text).toBe('The last one');
  });
});

describe('My Tasks (GET /api/cards/mine), paged', () => {
  const mine = (t, query = '') => as(request(app).get(`/api/cards/mine${query}`), t.token);

  test(`at most ${MY_TASKS_PAGE} per page; following \`next\` returns every card exactly once, oldest first`, async () => {
    expect(MY_TASKS_PAGE).toBe(200);
    const t = await setup();
    const total = MY_TASKS_PAGE + 5;
    const seeded = await seedCards(t, total, { assignees: [t.owner._id] });
    const first = (await mine(t).expect(200)).body.data;
    expect(first.items).toHaveLength(MY_TASKS_PAGE);
    expect(typeof first.next).toBe('string');
    const second = (await mine(t, `?after=${first.next}`).expect(200)).body.data;
    expect(second.items).toHaveLength(5);
    expect(second.next).toBeNull();
    const ids = [...first.items, ...second.items].map((c) => c.id);
    expect(new Set(ids).size).toBe(total);
    expect(ids).toEqual(seeded.map((c) => c.displayId)); // created in this order
  });

  test('a short list fits on one page, with no cursor', async () => {
    const t = await setup();
    await seedCards(t, 3, { assignees: [t.owner._id] });
    const { items, next } = (await mine(t).expect(200)).body.data;
    expect(items).toHaveLength(3);
    expect(next).toBeNull();
  });

  test('the page size cannot be changed: unknown parameters are refused', async () => {
    const t = await setup();
    await seedCards(t, 3, { assignees: [t.owner._id] });
    for (const query of ['?limit=5000', '?pageSize=1000', '?after=x&limit=1']) {
      const response = await mine(t, query).expect(400);
      expect(response.body.success).toBe(false);
    }
  });

  test('a malformed or tampered cursor is refused, never treated as the first page', async () => {
    const t = await setup();
    const bad = [
      'not-a-cursor!',
      Buffer.from(JSON.stringify({ c: 'yesterday', i: '0'.repeat(24) })).toString('base64url'),
      Buffer.from(JSON.stringify({ c: 1, i: '{"$ne":null}' })).toString('base64url'),
      Buffer.from('{not json').toString('base64url'),
      // A safe integer past the last valid date (8.64e15 ms): Invalid Date, which the database
      // query cannot use. Refused here rather than failing as a server error.
      Buffer.from(JSON.stringify({ c: 8.64e15 + 1, i: '0'.repeat(24) })).toString('base64url'),
      Buffer.from(JSON.stringify({ c: Number.MAX_SAFE_INTEGER, i: '0'.repeat(24) })).toString('base64url'),
    ];
    for (const after of bad) {
      const response = await mine(t, `?after=${encodeURIComponent(after)}`).expect(400);
      expect(response.body.message).toBe("This list can't be continued. Reload the page.");
    }
    await mine(t, '?after[$gt]=x').expect(400); // an object, not a string
  });

  test('a cursor only says where to continue: another account using it still sees only its own cards', async () => {
    const t = await setup();
    await seedCards(t, MY_TASKS_PAGE + 2, { assignees: [t.owner._id] });
    const { next } = (await mine(t).expect(200)).body.data;
    // A second member of the same workspace with one card of their own, created after the owner's.
    const member = await User.create({ name: 'Mia Test', firstName: 'Mia', initials: 'MT', email: 'mia@team3.dev', passwordHash, color: 'var(--user-2)', verified: true, activeWorkspace: t.workspace._id });
    await Membership.create({ user: member._id, workspace: t.workspace._id, role: 'member' });
    const [theirs] = await seedCards(t, 1, { assignees: [member._id] });
    const memberToken = (await request(app).post('/api/auth/login').send({ email: member.email, password: PASSWORD }).expect(200)).body.data.accessToken;
    // The owner's cursor, replayed by the member: only the member's own card, none of the owner's.
    const other = (await as(request(app).get(`/api/cards/mine?after=${next}`), memberToken).expect(200)).body.data;
    expect(other).toEqual({ items: [expect.objectContaining({ id: theirs.displayId, assigneeIds: [String(member._id)] })], next: null });
    // A cursor from before every card, as a forger might send, gives the owner's first page again
    // and nothing else: the query is still limited to their own assigned cards.
    const start = Buffer.from(JSON.stringify({ c: 0, i: '0'.repeat(24) })).toString('base64url');
    const forged = (await mine(t, `?after=${start}`).expect(200)).body.data;
    expect(forged.items).toHaveLength(MY_TASKS_PAGE);
    expect(forged.items.every((c) => c.assigneeIds.includes(String(t.owner._id)))).toBe(true);
  });
});
