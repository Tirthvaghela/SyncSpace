// Real-time load and latency test: N people (default 50) signed in at once, each with a live
// Socket.io connection in the same board, while some of them edit cards. Measures, for every
// edit, the time from sending PATCH /api/cards/:id until each other person's socket receives the
// matching card:updated (matched by clientMutationId), and reports percentiles against the
// proposal's 300 ms target.
//
// Self-contained and disposable: it starts an in-memory MongoDB (database
// "syncspace-presence-scratch", the only one the scratch launcher accepts) and the normal API
// through server/tests/scratch/startScratchServer.js, seeds the people straight into that
// database, and removes everything when it ends. It never reads server/.env's MONGODB_URI.
// It uses only the server's existing dependencies (socket.io-client, mongodb, argon2,
// mongodb-memory-server). Run from the repository root after `npm ci` in server/:
//
//   node tests/load/realtimeLatency.mjs                       # 50 people, 60 s, 5 edits/s
//   USERS=50 DURATION_S=120 EDITS_PER_S=10 EDITORS=10 node tests/load/realtimeLatency.mjs
//   node tests/load/realtimeLatency.mjs --out results.json    # also write the numbers
//
// Each person signs in from their own made-up client address (X-Forwarded-For, with the
// server's TRUST_PROXY=1), as they would from their own machines, so per-address rate limits
// count each person separately. Everything runs on one machine: no network between the
// clients and the server, and the clients share the server's CPU.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = fileURLToPath(new URL('../../server/', import.meta.url));
const require = createRequire(new URL('package.json', `file:///${SERVER_DIR.replace(/\\/g, '/')}`));
const { MongoMemoryServer } = require('mongodb-memory-server');
const { MongoClient } = require('mongodb');
const argon2 = require('argon2');
const { io } = require('socket.io-client');

const USERS = Number(process.env.USERS ?? 50);
const DURATION_S = Number(process.env.DURATION_S ?? 60);
const EDITS_PER_S = Number(process.env.EDITS_PER_S ?? 5);
const EDITORS = Math.min(Number(process.env.EDITORS ?? 5), USERS - 1);
const TARGET_MS = 300;
const OUT = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : null;
const PASSWORD = `load-test-${randomUUID()}`;
const CLIENT_URL = 'http://localhost:5174';
const log = (...args) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...args);

const freePort = () => new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null);
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const round = (v) => (v === null ? null : Math.round(v * 10) / 10);
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)), p90: round(percentile(sorted, 90)), p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)), max: round(sorted.at(-1) ?? null),
    mean: round(sorted.length ? sorted.reduce((a, b) => a + b, 0) / sorted.length : null),
  };
};

async function startApi(uri, port) {
  const child = spawn(process.execPath, ['tests/scratch/startScratchServer.js'], {
    cwd: SERVER_DIR,
    env: { ...process.env, SCRATCH_MONGODB_URI: uri, PORT: String(port), CLIENT_URL, TRUST_PROXY: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`The API did not start:\n${output}`)), 60_000);
    const read = (chunk) => {
      output += chunk;
      if (/Server running on port \d+/.test(output)) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`The API exited (${code}):\n${output}`)); });
  });
  await ready;
  child.removeAllListeners('exit');
  return child;
}

async function seed(uri) {
  const client = await MongoClient.connect(uri);
  const db = client.db();
  const passwordHash = await argon2.hash(PASSWORD, { type: argon2.argon2id });
  const now = new Date();
  const people = Array.from({ length: USERS }, (_, i) => ({
    name: `Load User ${i}`, firstName: `Load${i}`, initials: 'LU', email: `load${i}@load.test`, passwordHash,
    verified: true, color: `var(--user-${(i % 8) + 1})`, activeWorkspace: null, createdAt: now, updatedAt: now,
  }));
  const { insertedIds } = await db.collection('users').insertMany(people);
  const ids = Object.values(insertedIds);
  const { insertedId: workspace } = await db.collection('workspaces').insertOne({ name: 'Load test', slug: 'load-test', badge: 'LT', owner: ids[0], createdAt: now, updatedAt: now });
  await db.collection('memberships').insertMany(ids.map((user, i) => ({ user, workspace, role: i === 0 ? 'owner' : 'member', createdAt: now, updatedAt: now })));
  await db.collection('users').updateMany({ _id: { $in: ids } }, { $set: { activeWorkspace: workspace } });
  await client.close();
  return people.map((p) => p.email);
}

async function main() {
  log(`${USERS} people, ${DURATION_S} s, ${EDITS_PER_S} edits/s by ${EDITORS} editors; target p95 < ${TARGET_MS} ms`);
  const mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri('syncspace-presence-scratch');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let api;
  const sockets = [];
  try {
    api = await startApi(uri, port);
    const emails = await seed(uri);
    log('API up and people seeded; signing in');

    const call = async (method, path, { token, body, from } = {}) => {
      const started = performance.now();
      const response = await fetch(`${base}/api${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json', Origin: CLIENT_URL, 'X-Forwarded-For': from ?? '10.9.9.9',
          ...(token && { Authorization: `Bearer ${token}` }),
        },
        body: body && JSON.stringify(body),
      });
      const ms = performance.now() - started;
      const json = await response.json().catch(() => null);
      if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${json?.message ?? ''}`);
      return { data: json.data, ms };
    };
    const address = (i) => `10.${Math.floor(i / 250)}.${i % 250}.${(i % 7) + 1}`;

    // Sign in a few at a time (each password check is a deliberate Argon2id cost).
    const tokens = new Array(USERS);
    for (let i = 0; i < USERS; i += 5) {
      await Promise.all(emails.slice(i, i + 5).map(async (email, k) => {
        tokens[i + k] = (await call('POST', '/auth/login', { body: { email, password: PASSWORD }, from: address(i + k) })).data.accessToken;
      }));
    }

    const owner = tokens[0];
    const board = (await call('POST', '/boards', { token: owner, body: { name: 'Load board', template: 'sprint' } })).data;
    const { lists } = (await call('GET', `/boards/${board.id}`, { token: owner })).data;
    const cards = [];
    for (let e = 0; e < EDITORS; e += 1) {
      const { card } = (await call('POST', `/boards/${board.id}/cards`, {
        token: owner, body: { listId: lists[0].id, title: `Load card ${e}`, position: e + 1, clientMutationId: `m_seed_${e}` },
      })).data;
      cards.push(card.id);
    }
    log(`Board ${board.id} with ${cards.length} cards; connecting ${USERS} sockets`);

    // Every person connects and joins the board.
    const sent = new Map(); // clientMutationId -> { at, editor }
    const latencies = [];
    const received = new Map(); // clientMutationId -> count
    let joinFailures = 0;
    await Promise.all(tokens.map((token, i) => new Promise((resolve) => {
      const socket = io(base, { auth: { token }, transports: ['websocket'], reconnection: false, extraHeaders: { Origin: CLIENT_URL } });
      sockets.push(socket);
      socket.on('card:updated', (payload) => {
        const edit = sent.get(payload.clientMutationId);
        if (!edit || edit.editor === i) return; // only other people's screens count
        latencies.push(performance.now() - edit.at);
        received.set(payload.clientMutationId, (received.get(payload.clientMutationId) ?? 0) + 1);
      });
      socket.on('connect', () => {
        socket.timeout(10_000).emit('board:join', { boardId: board.id }, (err, reply) => {
          if (err || reply?.error) joinFailures += 1;
          resolve();
        });
      });
      socket.on('connect_error', () => { joinFailures += 1; resolve(); });
    })));
    const connected = sockets.filter((s) => s.connected).length;
    log(`${connected}/${USERS} connected, ${joinFailures} join failures; editing for ${DURATION_S} s`);

    // Editors 1..EDITORS each edit their own card, together EDITS_PER_S a second.
    const httpTimes = [];
    let httpErrors = 0;
    let seq = 0;
    const inflight = new Set();
    const ends = Date.now() + DURATION_S * 1000;
    const interval = 1000 / EDITS_PER_S;
    while (Date.now() < ends) {
      const n = seq;
      seq += 1;
      const editor = 1 + (n % EDITORS);
      const clientMutationId = `m_load_${n}`;
      sent.set(clientMutationId, { at: performance.now(), editor });
      const request = call('PATCH', `/cards/${cards[n % EDITORS]}`, {
        token: tokens[editor], from: address(editor), body: { changes: { title: `Load edit ${n}` }, clientMutationId },
      }).then(({ ms }) => { httpTimes.push(ms); }, () => { httpErrors += 1; }).finally(() => inflight.delete(request));
      inflight.add(request);
      await new Promise((resolve) => { setTimeout(resolve, interval); });
    }
    await Promise.all(inflight);
    await new Promise((resolve) => { setTimeout(resolve, 2000); }); // last deliveries

    const receivers = connected - 1; // everyone connected except the editor
    const expected = seq * receivers;
    const delivery = summary(latencies);
    const result = {
      when: new Date().toISOString(), node: process.version, platform: `${process.platform} ${process.arch}`,
      users: USERS, connected, joinFailures, durationS: DURATION_S, editsPerS: EDITS_PER_S, editors: EDITORS,
      edits: seq, httpErrors, deliveriesExpected: expected, deliveriesReceived: latencies.length,
      deliveryRatio: expected ? Math.round((latencies.length / expected) * 10000) / 100 : null,
      editToOthersMs: delivery, httpPatchMs: summary(httpTimes),
      targetMs: TARGET_MS, p95UnderTarget: delivery.p95 !== null && delivery.p95 < TARGET_MS,
    };
    console.log(JSON.stringify(result, null, 2));
    if (OUT) writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.p95UnderTarget && result.deliveryRatio === 100 && !httpErrors && !joinFailures ? 0 : 1;
  } finally {
    for (const socket of sockets) socket.disconnect();
    if (api) await new Promise((resolve) => { api.once('exit', resolve); api.kill(); });
    await mongo.stop();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
