import http from 'node:http';
import jwt from 'jsonwebtoken';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import app from '../../src/app.js';
import { Membership, User, Workspace } from '../../src/models/index.js';
import { attachRealtime } from '../../src/realtime/io.js';

// Shared by the Socket.io integration tests: the real app and Socket.io on one HTTP server
// bound to port 0, and real socket.io-client connections to it.
export const SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
export const PASSWORD = 'correct-horse-battery-9';
export const CLIENT_URL = 'http://localhost:5173';

export async function startRealtimeServer() {
  const server = http.createServer(app);
  const realtime = attachRealtime(server, { clientUrl: CLIENT_URL });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = new Set();
  // No automatic reconnection, so every test decides what happens next.
  const connect = (auth, options = {}) => {
    const client = connectClient(url, { auth, transports: ['websocket'], reconnection: false, forceNew: true, ...options });
    clients.add(client);
    return client;
  };
  const stop = async () => {
    clients.forEach((client) => client.disconnect());
    await realtime.close();
    await new Promise((resolve) => { server.close(resolve); });
  };
  return { server, realtime, url, connect, stop };
}

// Resolves when connected; rejects with the refusal.
export const connected = (client) => new Promise((resolve, reject) => {
  client.once('connect', () => resolve(client));
  client.once('connect_error', reject);
});
// Resolves with the refusal; rejects if the connection is accepted.
export const refused = (client) => new Promise((resolve, reject) => {
  client.once('connect_error', resolve);
  client.once('connect', () => reject(new Error('The connection was accepted')));
});
export const join = (client, payload) => client.timeout(3000).emitWithAck('board:join', payload);
export const nextEvent = (client, event, ms = 1500) => new Promise((resolve) => {
  const timer = setTimeout(() => { client.off(event, on); resolve(undefined); }, ms);
  function on(payload) { clearTimeout(timer); resolve(payload); }
  client.once(event, on);
});
export const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The server-side socket for a client, by id.
export async function serverSocket(realtime, client) {
  return (await realtime.io.fetchSockets()).find((s) => s.id === client.id);
}

export const person = (first, n, passwordHash, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${n})`, verified: true, ...extra,
});
export async function workspaceOf(owner, slug, others = []) {
  const workspace = await Workspace.create({ name: `Space ${slug}`, slug, badge: 'SP', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], ...others]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  return workspace;
}
export async function signIn(user) {
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
  return response.body.data.accessToken;
}
export const createBoard = async (token, name = 'Sprint') => (await request(app).post('/api/boards').set('Authorization', `Bearer ${token}`).send({ name, template: 'sprint' }).expect(201)).body.data;

// A token for a real sign-in, with claims changed for the test.
export function tokenLike(realToken, { exp, iss = 'syncspace-api', aud = 'syncspace-web', secret = SECRET } = {}) {
  const { sub, sid, exp: realExp } = jwt.decode(realToken);
  return jwt.sign({ sub, sid, iss, aud, exp: exp ?? realExp }, secret, { algorithm: 'HS256' });
}
