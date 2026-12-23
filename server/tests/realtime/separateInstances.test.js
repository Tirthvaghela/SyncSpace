import { spawn } from 'node:child_process';
import http from 'node:http';
import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import * as models from '../../src/models/index.js';
import { RefreshTokenSession } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { createTestDatabaseServer } from '../setup/database.js';
import { CLIENT_URL, PASSWORD, SECRET, connected, pause, person, refused, workspaceOf } from './helpers.js';

// Two genuinely separate API instances (two Node processes, tests/realtime/separateInstance.js),
// sharing only the test MongoDB, as two servers on Render would share Atlas. Without Redis (none is
// started here), no Socket.io message passes between them: each instance must close its own sockets
// of a sign-in that went idle or was revoked elsewhere, from MongoDB alone (src/realtime/idleSweep.js,
// here every 300 ms instead of every 30 s). With Redis, revocations also reach the main namespace of
// the other instance at once through the adapter; that path is not exercised here.
jest.setTimeout(120_000);

const MINUTE = 60_000;
let mongo;
const instances = [];
const clients = new Set();

function startInstance(uri) {
  const child = spawn(process.execPath, ['tests/realtime/separateInstance.js'], {
    cwd: new URL('../../', import.meta.url),
    env: { ...process.env, MONGODB_URI: uri, JWT_ACCESS_SECRET: SECRET, CLIENT_URL, IDLE_SWEEP_MS: '300' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`An instance did not start:\n${output}`)), 60_000);
    const read = (chunk) => {
      output += chunk;
      const ready = /READY (\d+)/.exec(output);
      if (ready) {
        clearTimeout(timer);
        const instance = { child, pid: child.pid, url: `http://127.0.0.1:${ready[1]}` };
        instances.push(instance);
        resolve(instance);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`An instance exited (${code}):\n${output}`)); });
  });
}

beforeAll(async () => {
  mongo = await createTestDatabaseServer();
  const uri = mongo.getUri('syncspace-instances');
  await connectDatabase(uri);
  await Promise.all(Object.values(models).map((model) => model.init()));
  await Promise.all([startInstance(uri), startInstance(uri)]);
}, 180_000);
afterEach(async () => {
  clients.forEach((client) => client.disconnect());
  clients.clear();
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
});
afterAll(async () => {
  // Each instance stops itself when its stdin closes; wait until it has, and drop the pipes.
  await Promise.all(instances.map(({ child }) => new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); }, 5000);
    child.once('close', () => { clearTimeout(timer); resolve(); }); // exited, and its pipes closed
    child.stdin.end();
  })));
  http.globalAgent.destroy(); // keep-alive connections to the instances (requests above)
  await disconnectDatabase();
  await mongo?.stop();
});

const [A, B] = [0, 1];
const connect = (instance, token, namespace = '') => {
  const client = connectClient(`${instances[instance].url}${namespace}`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  clients.add(client);
  return client;
};
async function login(instance, user) {
  const response = await request(instances[instance].url).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  const token = response.body.data.accessToken;
  const cookie = response.headers['set-cookie'].find((c) => c.startsWith('syncspace_refresh=')).split(';')[0];
  return { token, cookie, family: jwt.decode(token).sid };
}
const ended = (client) => new Promise((resolve) => { client.once('disconnect', resolve); });
function within(promise, ms, what) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}
async function someone() {
  const mimansa = await person('Mimansa', 3, await hashPassword(PASSWORD));
  await workspaceOf(mimansa, 'team-3');
  return mimansa;
}

test('they really are separate processes', () => {
  expect(instances).toHaveLength(2);
  expect(instances[A].pid).not.toBe(instances[B].pid);
  expect(instances[A].pid).not.toBe(process.pid);
  expect(instances[A].url).not.toBe(instances[B].url);
});

test('12a. a sign-in that goes idle loses its sockets on both instances, both namespaces; another sign-in stays', async () => {
  const mimansa = await someone();
  const laptop = await login(A, mimansa);
  const phone = await login(B, mimansa);
  const sockets = await Promise.all([
    connected(connect(A, laptop.token)), connected(connect(A, laptop.token, '/notes')),
    connected(connect(B, laptop.token)), connected(connect(B, laptop.token, '/notes')),
  ]);
  const phoneTab = await connected(connect(B, phone.token));
  const gone = sockets.map(ended);
  await RefreshTokenSession.updateMany({ family: laptop.family }, { $set: { lastUserActivityAt: new Date(Date.now() - 21 * MINUTE) } });
  const reasons = await within(Promise.all(gone), 5000, 'Every socket closing');
  expect(reasons).toEqual(Array(4).fill('io server disconnect'));
  await pause(800); // several more sweeps
  expect(phoneTab.connected).toBe(true);
  for (const instance of [A, B]) {
    expect((await refused(connect(instance, laptop.token))).message).toBe('Your session has ended. Log in again.');
  }
  expect(await RefreshTokenSession.countDocuments({ family: laptop.family, revokedAt: null })).toBe(0); // ended, not only refused
});

test('12b. logging out on one instance closes the sockets on the other too', async () => {
  const mimansa = await someone();
  const session = await login(A, mimansa);
  const onA = await connected(connect(A, session.token));
  const onB = await connected(connect(B, session.token));
  const notesOnB = await connected(connect(B, session.token, '/notes'));
  const gone = [ended(onA), ended(onB), ended(notesOnB)];
  await request(instances[A].url).post('/api/auth/logout').set('Origin', CLIENT_URL).set('Cookie', session.cookie).expect(200);
  expect(await within(Promise.all(gone), 5000, 'Every socket closing')).toEqual(Array(3).fill('io server disconnect'));
});

test('activity reported to one instance keeps the sockets on the other connected', async () => {
  const mimansa = await someone();
  const session = await login(A, mimansa);
  const onB = await connected(connect(B, session.token));
  await RefreshTokenSession.updateMany({ family: session.family }, { $set: { lastUserActivityAt: new Date(Date.now() - 19 * MINUTE) } });
  await request(instances[A].url).post('/api/auth/activity').set('Authorization', `Bearer ${session.token}`).expect(200);
  await pause(1200); // several sweeps on both
  expect(onB.connected).toBe(true);
});
