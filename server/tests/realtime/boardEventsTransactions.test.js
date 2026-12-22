import http from 'node:http';
import { jest } from '@jest/globals';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import app from '../../src/app.js';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import * as models from '../../src/models/index.js';
import { attachRealtime } from '../../src/realtime/io.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { supportsTransactions } from '../../src/services/workspaceService.js';
import { SECRET, pause } from './helpers.js';

// Board events with transactions (as on Atlas): sent only after the transaction commits, and
// never for one that rolls back. One-member in-memory replica set.
const { Board, Membership, MutationRecord, User, Workspace } = models;
process.env.JWT_ACCESS_SECRET = SECRET;
jest.setTimeout(30_000);

let replSet;
let server;
let realtime;
let client;
let seen;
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
  server = http.createServer(app);
  realtime = attachRealtime(server, { clientUrl: 'http://localhost:5173' });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const user = await User.create({ name: 'Nova Test', firstName: 'Nova', initials: 'NT', email: 'nova@team3.dev', passwordHash: await hashPassword('correct-horse-battery-9'), color: 'var(--user-3)', verified: true });
  const workspace = await Workspace.create({ name: 'Space', slug: 'space', badge: 'SP', owner: user._id });
  await Membership.create({ user: user._id, workspace: workspace._id, role: 'owner' });
  await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  token = (await request(app).post('/api/auth/login').send({ email: user.email, password: 'correct-horse-battery-9' }).expect(200)).body.data.accessToken;
  board = (await request(app).post('/api/boards').set('Authorization', `Bearer ${token}`).send({ name: 'B', template: 'sprint' }).expect(201)).body.data;
  listId = (await request(app).get(`/api/boards/${board.id}`).set('Authorization', `Bearer ${token}`)).body.data.lists[1].id;
  client = connectClient(`http://127.0.0.1:${server.address().port}`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject); });
  await client.timeout(3000).emitWithAck('board:join', { boardId: board.id });
  seen = [];
  client.onAny((name, payload) => seen.push({ name, payload }));
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  jest.restoreAllMocks();
  client.disconnect();
  await realtime.close();
  await new Promise((resolve) => { server.close(resolve); });
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  await disconnectDatabase();
  await replSet?.stop();
});

const addCard = (title, position = 1) => request(app).post(`/api/boards/${board.id}/cards`).set('Authorization', `Bearer ${token}`).send({ listId, title, position, clientMutationId: mid() });
async function until(count, ms = 3000) {
  const start = Date.now();
  while (seen.length < count && Date.now() - start < ms) await pause(20);
  return seen;
}

describe('board events with transactions', () => {
  test('a change in a transaction is sent once, after it commits', async () => {
    expect(await supportsTransactions()).toBe(true);
    const transaction = jest.spyOn(mongoose.connection, 'transaction');
    const response = await addCard('One').expect(201);
    const [event] = await until(1);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(event).toMatchObject({ name: 'card:created', payload: { version: 2, card: response.body.data.card } });
    expect(await models.Card.exists({ displayId: event.payload.card.id })).toBeTruthy();
  });

  test('a transaction that rolls back sends nothing', async () => {
    jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
    expect((await addCard('Lost')).status).toBe(500);
    await pause(600);
    expect(seen).toEqual([]);
    expect((await Board.findById(board.id)).version).toBe(1); // rolled back with the transaction
  });

  test('a renumbering move in one transaction sends both events, with consecutive versions', async () => {
    const a = (await addCard('A').expect(201)).body.data.card;
    const b = (await addCard('B').expect(201)).body.data.card;
    await request(app).patch(`/api/cards/${b.id}/move`).set('Authorization', `Bearer ${token}`).send({ listId, position: 1, clientMutationId: mid() }).expect(200);
    const events = (await until(4)).slice(2);
    expect(events.map((e) => [e.name, e.payload.version])).toEqual([['card:moved', 4], ['card:moved', 5]]);
    expect(events[1].payload.rebalanced).toEqual([{ id: a.id, position: 1 }, { id: b.id, position: 2 }]);
  });
});

describe('notifications with transactions', () => {
  test('a rolled-back assignment sends no notification; a committed one sends exactly one', async () => {
    const owner = await User.findOne({ email: 'nova@team3.dev' });
    const mate = await User.create({ name: 'Mimansa Test', firstName: 'Mimansa', initials: 'MT', email: 'mimansa@team3.dev', passwordHash: await hashPassword('correct-horse-battery-9'), color: 'var(--user-3)', verified: true });
    await Membership.create({ user: mate._id, workspace: owner.activeWorkspace, role: 'member' });
    await User.updateOne({ _id: mate._id }, { activeWorkspace: owner.activeWorkspace });
    const mateToken = (await request(app).post('/api/auth/login').send({ email: mate.email, password: 'correct-horse-battery-9' }).expect(200)).body.data.accessToken;
    const mateClient = connectClient(`http://127.0.0.1:${server.address().port}`, { auth: { token: mateToken }, transports: ['websocket'], reconnection: false, forceNew: true });
    await new Promise((resolve, reject) => { mateClient.once('connect', resolve); mateClient.once('connect_error', reject); });
    const received = [];
    mateClient.on('notification:new', (item) => received.push(item));
    try {
      const card = (await addCard('Card').expect(201)).body.data.card;
      const assign = () => request(app).patch(`/api/cards/${card.id}`).set('Authorization', `Bearer ${token}`)
        .send({ changes: { assigneeIds: [String(mate._id)] }, clientMutationId: mid() });
      jest.spyOn(MutationRecord, 'updateOne').mockRejectedValueOnce(new Error('connection reset'));
      expect((await assign()).status).toBe(500);
      await pause(600);
      expect(received).toEqual([]);
      expect(await models.Notification.countDocuments()).toBe(0); // rolled back with the transaction
      await assign().expect(200);
      const start = Date.now();
      while (!received.length && Date.now() - start < 3000) await pause(20);
      await pause(300);
      expect(received.map((n) => [n.type, n.userId])).toEqual([['assignment', String(mate._id)]]);
    } finally {
      mateClient.disconnect();
    }
  });
});
