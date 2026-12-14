import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';

// Search against a replica set (Atlas is one): card and comment writes run in transactions there,
// so the search fields are written inside them, and an undone description edit undoes its text.
const { Card, Membership, MutationRecord, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
jest.setTimeout(60_000);

let replSet;
let seq = 0;
const mid = () => { seq += 1; return `m_stx_${seq}`; };
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
}, 180_000);
beforeEach(async () => { await Promise.all(rateLimitStores.map((store) => store.resetAll())); });
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  await disconnectDatabase();
  await replSet?.stop();
});

const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);

test('fields written in the transaction; searchable at once; an undone edit leaves the old text searchable', async () => {
  const owner = await User.create({
    name: 'Tirth Test', firstName: 'Tirth', initials: 'TT', email: 'tirth@team3.dev', passwordHash: await hashPassword(PASSWORD), color: 'var(--user-1)', verified: true,
  });
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  await Membership.create({ user: owner._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: owner._id }, { activeWorkspace: workspace._id });
  const token = (await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  const board = (await authed(request(app).post('/api/boards'), token).send({ name: 'Sprint', template: 'sprint' }).expect(201)).body.data;
  const { lists } = (await authed(request(app).get(`/api/boards/${board.id}`), token)).body.data;
  const { card } = (await authed(request(app).post(`/api/boards/${board.id}/cards`), token).send({ listId: lists[0].id, title: 'Release', position: 1, clientMutationId: mid() }).expect(201)).body.data;
  await authed(request(app).patch(`/api/cards/${card.id}`), token).send({ changes: { description: '<p>kubernetes rollout</p>' }, clientMutationId: mid() }).expect(200);
  await authed(request(app).post(`/api/cards/${card.id}/comments`), token).send({ id: 'c_stx_1', text: 'canary first', reply: false, clientMutationId: mid() }).expect(200);

  const find = (q) => authed(request(app).get('/api/search').query({ q }), token).expect(200);
  expect((await find('kubernetes')).body.data.cards.items.map((c) => c.id)).toEqual([card.id]);
  expect((await find('canary')).body.data.comments.items.map((c) => c.cardId)).toEqual([card.id]);

  // A description edit whose repeat record fails is rolled back with its plain text.
  const update = MutationRecord.updateOne.bind(MutationRecord);
  jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('disk full')).mockImplementation((...args) => update(...args));
  await authed(request(app).patch(`/api/cards/${card.id}`), token).send({ changes: { description: '<p>terraform</p>' }, clientMutationId: mid() }).expect(500);
  expect((await Card.findOne({ displayId: card.id }).lean()).descriptionText).toBe('kubernetes rollout');
  expect((await find('terraform')).body.data.cards.items).toEqual([]);
  expect((await find('kubernetes')).body.data.cards.items).toHaveLength(1);
});
