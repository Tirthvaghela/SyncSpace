import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';

// Atlas is a replica set, so in production a card write, the board version and the mutation
// record are written in one transaction. This file uses a one-member in-memory replica set.
const { Board, Card, Membership, MutationRecord, User, Workspace } = models;
const PASSWORD = 'correct-horse-battery-9';
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';

let replSet;
let token;
let board;
let listId;
let seq = 0;
const mid = () => { seq += 1; return `m_${seq}`; };
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const { hostname } = new URL(replSet.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) throw new Error(`Refusing to test against ${hostname}`);
  await connectDatabase(replSet.getUri('syncspace-test'));
  await Promise.all(Object.values(models).map((model) => model.init()));
}, 180_000);
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  const user = await User.create({
    name: 'Nova Test', firstName: 'Nova', initials: 'NT', email: 'nova@team3.dev',
    passwordHash: await hashPassword(PASSWORD), color: 'var(--user-3)', verified: true,
  });
  const workspace = await Workspace.create({ name: 'Space', slug: 'space', badge: 'SP', owner: user._id });
  await Membership.create({ user: user._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  token = (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
  board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${token}`).send({ name: 'B', template: 'sprint' }).expect(201)).body.data;
  listId = (await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${token}`)).body.data.lists[1].id;
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  await disconnectDatabase();
  await replSet?.stop();
});

const addCard = (body) => request(app).post(`/api/boards/${board.id}/cards`).set('Authorization', `Bearer ${token}`).send(body);
const editCard = (id, body) => request(app).patch(`/api/cards/${id}`).set('Authorization', `Bearer ${token}`).send(body);
const newCard = () => ({ listId, title: 'Card', position: 1, clientMutationId: mid() });
const boardVersion = async () => (await Board.findById(board.id)).version;

describe('card writes with transactions', () => {
  test('adding and editing a card each use one transaction', async () => {
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const { body } = await addCard(newCard()).expect(201);
    await editCard(body.data.card.id, { changes: { title: 'Edited' }, clientMutationId: mid() }).expect(200);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(await boardVersion()).toBe(3);
  });

  test('a failure after the card was written rolls everything back without any manual undo', async () => {
    jest.spyOn(Board, 'findOneAndUpdate').mockRejectedValueOnce(new Error('disk full'));
    const deleteOne = jest.spyOn(Card, 'deleteOne');
    const body = newCard();
    expect((await addCard(body)).status).toBe(500);
    expect(deleteOne).not.toHaveBeenCalled();
    expect(await Card.countDocuments()).toBe(0);
    expect(await boardVersion()).toBe(1); // a new board starts at 1
    expect(await MutationRecord.countDocuments({ clientMutationId: body.clientMutationId })).toBe(0);
    await addCard(body).expect(201);
  });

  test('a failed edit is rolled back, card version included', async () => {
    const { body } = await addCard(newCard()).expect(201);
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    expect((await editCard(body.data.card.id, { changes: { title: 'Lost' }, clientMutationId: mid() })).status).toBe(500);
    expect(await Card.findOne()).toMatchObject({ title: 'Card', version: 1 });
    expect(await boardVersion()).toBe(2); // raised once, by adding the card
  });

  test('concurrent adds get distinct positions, and duplicates of one add make one card', async () => {
    const responses = await Promise.all(Array.from({ length: 4 }, () => addCard(newCard())));
    expect(new Set(responses.map((r) => r.body.data.card.position)).size).toBe(4);
    const same = newCard();
    const repeats = await Promise.all([addCard(same), addCard(same), addCard(same)]);
    expect(new Set(repeats.map((r) => r.body.data.card.id)).size).toBe(1);
    expect(await Card.countDocuments()).toBe(5);
  });
});

describe('moving cards with transactions', () => {
  const moveCard = (id, body) => request(app).patch(`/api/cards/${id}/move`).set('Authorization', `Bearer ${token}`).send(body);
  async function threeCards() {
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push((await addCard(newCard()).expect(201)).body.data.card.id);
    return ids;
  }

  test('a move uses one transaction and raises the board version once', async () => {
    const [a] = await threeCards();
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const { body } = await moveCard(a, { listId, position: 2.5, clientMutationId: mid() }).expect(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(body.data).toMatchObject({ card: { position: 2.5, version: 2 }, version: 5 });
    expect(await boardVersion()).toBe(5);
  });

  test('a failure after renumbering rolls everything back, renumbering included, without any manual undo', async () => {
    const [a] = await threeCards();
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    const updateOne = jest.spyOn(Card, 'updateOne');
    const body = { listId, position: 2, clientMutationId: mid() }; // ties with the second card
    expect((await moveCard(a, body)).status).toBe(500);
    expect(updateOne).not.toHaveBeenCalled();
    expect((await Card.find().sort({ position: 1 })).map((c) => [c.displayId, c.position, c.version])).toEqual([[a, 1, 1], ['TND-2', 2, 1], ['TND-3', 3, 1]]);
    expect(await boardVersion()).toBe(4);
    expect(await MutationRecord.countDocuments({ clientMutationId: body.clientMutationId })).toBe(0);
    await moveCard(a, body).expect(200);
  });

  test('simultaneous moves to the same spot are serialized by the board and never share a position', async () => {
    const ids = await threeCards();
    const responses = await Promise.all(ids.map((id) => moveCard(id, { listId, position: 0.5, clientMutationId: mid() })));
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const positions = (await Card.find()).map((c) => c.position);
    expect(new Set(positions).size).toBe(3);
  });
});

describe('deleting cards with transactions', () => {
  const removeCard = (id, body) => request(app).delete(`/api/cards/${id}`).set('Authorization', `Bearer ${token}`).send(body);

  test('a delete uses one transaction, removes the card and its comments, and raises the version once', async () => {
    const { body } = await addCard(newCard()).expect(201);
    const card = await Card.findOne({ displayId: body.data.card.id });
    await models.Comment.create({ clientId: 'c_1', card: card._id, author: card.assignees[0], text: 'Hi' });
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const response = await removeCard(body.data.card.id, { clientMutationId: mid() }).expect(200);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(response.body.data).toEqual({ version: 3 });
    expect(await Card.countDocuments()).toBe(0);
    expect(await models.Comment.countDocuments()).toBe(0);
  });

  test('a failure rolls the card, its comments and the version back without any manual undo', async () => {
    const { body } = await addCard(newCard()).expect(201);
    const card = await Card.findOne({ displayId: body.data.card.id }).lean();
    await models.Comment.create({ clientId: 'c_1', card: card._id, author: card.assignees[0], text: 'Hi' });
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    const insertMany = jest.spyOn(Card.collection, 'insertMany');
    const request = { clientMutationId: mid() };
    expect((await removeCard(card.displayId, request)).status).toBe(500);
    expect(insertMany).not.toHaveBeenCalled();
    expect(await Card.findById(card._id).lean()).toEqual(card);
    expect(await models.Comment.countDocuments({ card: card._id })).toBe(1);
    expect(await boardVersion()).toBe(2);
    expect(await MutationRecord.countDocuments({ clientMutationId: request.clientMutationId })).toBe(0);
    await removeCard(card.displayId, request).expect(200);
  });

  test('concurrent deletes of one card by different requests: one succeeds, the version rises once', async () => {
    const { body } = await addCard(newCard()).expect(201);
    const responses = await Promise.all([1, 2, 3].map(() => removeCard(body.data.card.id, { clientMutationId: mid() })));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 404, 404]);
    expect(await boardVersion()).toBe(3);
  });
});

describe('activity and notifications with transactions', () => {
  test('a failed edit rolls back its activity entries and notifications with everything else', async () => {
    const { body } = await addCard(newCard()).expect(201);
    const owner = await User.findOne({ email: 'nova@team3.dev' });
    const teammate = await User.create({ name: 'Mimansa Test', firstName: 'Mimansa', initials: 'MT', email: 'mimansa@team3.dev', passwordHash: `$2b$12$${'a'.repeat(53)}`, color: 'var(--user-3)', verified: true });
    await models.Membership.create({ user: teammate._id, workspace: owner.activeWorkspace, role: 'member' });
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    const response = await request(app).patch(`/api/cards/${body.data.card.id}`).set('Authorization', `Bearer ${token}`)
      .send({ changes: { title: 'Lost', assigneeIds: [String(teammate._id)] }, clientMutationId: mid() });
    expect(response.status).toBe(500);
    expect((await models.ActivityLog.find()).map((a) => a.text)).toEqual([`created ${body.data.card.id}`]);
    expect(await models.Notification.countDocuments()).toBe(0);
  });

  test('a successful move and delete each log once inside their transaction', async () => {
    const { body } = await addCard(newCard()).expect(201);
    const done = (await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${token}`)).body.data.lists.at(-1).id;
    await request(app).patch(`/api/cards/${body.data.card.id}/move`).set('Authorization', `Bearer ${token}`).send({ listId: done, position: 1, clientMutationId: mid() }).expect(200);
    await request(app).delete(`/api/cards/${body.data.card.id}`).set('Authorization', `Bearer ${token}`).send({ clientMutationId: mid() }).expect(200);
    expect((await models.ActivityLog.find().sort({ createdAt: 1, _id: 1 })).map((a) => a.text)).toEqual([
      `created ${body.data.card.id}`, `moved ${body.data.card.id} from To do to Done`, `deleted ${body.data.card.id}`,
    ]);
  });
});
