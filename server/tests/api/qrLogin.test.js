import { jest } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { io as connectClient } from 'socket.io-client';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { QrLoginSession, RefreshTokenSession, User } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { describeDevice, QR_CLAIM_GRACE_MS, QR_MAX_WRONG, QR_TTL_MS } from '../../src/services/auth/qrLogin.js';
import { hashToken } from '../../src/utils/tokenHash.js';
import { useTestDatabase } from '../setup/database.js';
import { CLIENT_URL, PASSWORD, SECRET, connected, pause, person, refused, signIn, startRealtimeServer, workspaceOf } from '../realtime/helpers.js';

// QR sign-in end to end against the real API, MongoDB and Socket.io (src/services/auth/qrLogin.js,
// src/realtime/qrLogin.js): a browser that is not signed in asks for a code, a signed-in verified
// person scans and approves it on another device, and the browser collects an ordinary sign-in.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(30_000);

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const EXPIRED = 'This sign-in code has expired. Show a new one on the other device.';

let passwordHash;
let rt;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  rt = await startRealtimeServer();
});
afterEach(async () => { await rt.stop(); });

const cookieOf = (response) => response.headers['set-cookie']?.find((c) => c.startsWith('syncspace_refresh='))?.split(';')[0];
const desktop = {
  create: () => request(app).post('/api/auth/qr').set('Origin', CLIENT_URL).set('User-Agent', DESKTOP_UA).expect(201).then((r) => r.body.data),
  claim: (secret) => request(app).post('/api/auth/qr/claim').set('Origin', CLIENT_URL).send({ secret }),
};
const phone = (token) => ({
  scan: (qrToken) => request(app).post('/api/auth/qr/scan').set('Authorization', `Bearer ${token}`).send({ token: qrToken }),
  approve: (qrToken, code) => request(app).post('/api/auth/qr/approve').set('Authorization', `Bearer ${token}`).send({ token: qrToken, code }),
  deny: (qrToken) => request(app).post('/api/auth/qr/deny').set('Authorization', `Bearer ${token}`).send({ token: qrToken }),
});
async function signedInPhone(first = 'Priyanka', n = 2, extra = {}) {
  const user = await person(first, n, passwordHash, extra);
  await workspaceOf(user, `space-${first.toLowerCase()}`);
  const response = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
  return { user, token: response.body.data?.accessToken, response };
}
const wrongCode = (code) => (code === 99 ? 98 : code + 1);
const waitFor = (client, status, ms = 3000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no "${status}" within ${ms}ms`)), ms);
  client.on('qr:status', (event) => { if (event.status === status) { clearTimeout(timer); resolve(event); } });
});
const clients = [];
const qrSocket = (secret) => {
  const client = connectClient(`${rt.url}/qr-login`, { auth: { secret }, transports: ['websocket'], reconnection: false, forceNew: true });
  clients.push(client);
  return client;
};
afterEach(() => { clients.splice(0).forEach((c) => c.disconnect()); });

describe('a new code', () => {
  test('is unpredictable, short-lived and stored only as hashes; the QR token is not the browser secret', async () => {
    const a = await desktop.create();
    const b = await desktop.create();
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new Set([a.token, a.secret, b.token, b.secret]).size).toBe(4);
    expect(a.matchCode).toBeGreaterThanOrEqual(10);
    expect(a.matchCode).toBeLessThanOrEqual(99);
    expect(a.expiresInSeconds).toBe(QR_TTL_MS / 1000);
    expect(QR_TTL_MS).toBeLessThanOrEqual(120_000);
    const stored = await QrLoginSession.findOne({}).select('+tokenHash +secretHash').lean();
    const raw = JSON.stringify(await QrLoginSession.find({}).select('+tokenHash +secretHash +matchCode').lean());
    expect(raw).not.toContain(a.token);
    expect(raw).not.toContain(a.secret);
    expect([hashToken(a.token), hashToken(b.token)]).toContain(stored.tokenHash);
    expect(stored.status).toBe('waiting');
  });

  test('is refused from another site, and asking alone signs no one in', async () => {
    await request(app).post('/api/auth/qr').set('Origin', 'https://evil.example').expect(403);
    const code = await desktop.create();
    const response = await desktop.claim(code.secret).expect(200);
    expect(response.body.data).toEqual({ status: 'waiting' });
    expect(cookieOf(response)).toBeUndefined();
    expect(await RefreshTokenSession.countDocuments()).toBe(0);
  });

  test('the device is described plainly, never with account data', () => {
    expect(describeDevice(DESKTOP_UA)).toBe('Chrome on Windows');
    expect(describeDevice('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15')).toBe('Safari on macOS');
    expect(describeDevice('')).toBe('A browser');
  });
});

describe('approving on a signed-in device', () => {
  test('scan → pick the number → approve → the desktop is signed in as the approver, with a normal session', async () => {
    const { user, token } = await signedInPhone();
    const code = await desktop.create();
    const scanned = await phone(token).scan(code.token).expect(200);
    expect(scanned.body.data).toEqual({
      device: 'Chrome on Windows', ip: expect.any(String), requestedAt: expect.any(String), expiresAt: expect.any(String), choices: expect.any(Array),
    });
    expect(scanned.body.data.choices).toHaveLength(3);
    expect(scanned.body.data.choices).toContain(code.matchCode);
    expect(new Set(scanned.body.data.choices).size).toBe(3);
    expect(JSON.stringify(scanned.body)).not.toContain('matchCode');
    expect((await desktop.claim(code.secret).expect(200)).body.data).toEqual({ status: 'scanned' });

    await phone(token).approve(code.token, code.matchCode).expect(200);
    const claimed = await desktop.claim(code.secret).expect(200);
    expect(claimed.body.data).toEqual({ status: 'signed-in', accessToken: expect.any(String), user: expect.objectContaining({ id: String(user._id), email: user.email }) });
    // A brand-new sign-in (its own session family), with the refresh cookie as at log-in.
    const cookie = cookieOf(claimed);
    expect(cookie).toBeDefined();
    const family = jwt.decode(claimed.body.data.accessToken).sid;
    expect(family).not.toBe(jwt.decode(token).sid);
    expect(await RefreshTokenSession.countDocuments({ family })).toBe(1);
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${claimed.body.data.accessToken}`).expect(200);
    expect(me.body.data.user?.id ?? me.body.data.id).toBe(String(user._id));
    await request(app).post('/api/auth/refresh').set('Origin', CLIENT_URL).set('Cookie', cookie).expect(200);
  });

  test('scanning again on the same account is fine and shows the same numbers', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    const first = (await phone(token).scan(code.token).expect(200)).body.data.choices;
    const again = (await phone(token).scan(code.token).expect(200)).body.data.choices;
    expect(again).toEqual(first);
  });

  test('a code used once can never be used again (replay)', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    await phone(token).approve(code.token, code.matchCode).expect(200);
    await desktop.claim(code.secret).expect(200);
    const replay = await desktop.claim(code.secret).expect(200);
    expect(replay.body.data).toEqual({ status: 'expired' });
    expect(cookieOf(replay)).toBeUndefined();
    expect((await phone(token).scan(code.token).expect(410)).body.message).toBe(EXPIRED);
    await phone(token).approve(code.token, code.matchCode).expect(410);
    expect(await RefreshTokenSession.countDocuments({ user: { $exists: true } })).toBe(2); // the phone's and one from the QR code
  });

  test('two claims at once: exactly one sign-in', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    await phone(token).approve(code.token, code.matchCode).expect(200);
    const results = await Promise.all([desktop.claim(code.secret), desktop.claim(code.secret), desktop.claim(code.secret)]);
    expect(results.map((r) => r.body.data.status).sort()).toEqual(['expired', 'expired', 'signed-in']);
  });

  test('a wrong number cancels the attempt at once: trying each number in turn never approves', async () => {
    expect(QR_MAX_WRONG).toBe(1); // three numbers are shown: more tries would let every guess through
    const { token } = await signedInPhone();
    const code = await desktop.create();
    const { choices } = (await phone(token).scan(code.token).expect(200)).body.data;
    const wrong = choices.filter((choice) => choice !== code.matchCode);
    const refused = await phone(token).approve(code.token, wrong[0]).expect(410);
    expect(refused.body.message).toBe('That was not the number shown. This sign-in was cancelled for your safety.');
    expect((await desktop.claim(code.secret).expect(200)).body.data).toEqual({ status: 'denied' });
    // The other numbers, the right one included, do nothing now.
    await phone(token).approve(code.token, wrong[1]).expect(410);
    await phone(token).approve(code.token, code.matchCode).expect(410);
    const claimed = await desktop.claim(code.secret);
    expect(claimed.body.data).toEqual({ status: 'denied' });
    expect(cookieOf(claimed)).toBeUndefined();
    expect(await RefreshTokenSession.countDocuments({})).toBe(1); // the phone's own only
    // Not a number at all is not counted as a guess.
    const other = await desktop.create();
    await phone(token).scan(other.token).expect(200);
    await phone(token).approve(other.token, 'twelve').expect(400);
    await phone(token).approve(other.token, other.matchCode).expect(200);
  });

  test('a right and a wrong number at the same moment: either approved or cancelled, never both', async () => {
    const { token } = await signedInPhone();
    for (let round = 0; round < 8; round += 1) {
      const code = await desktop.create();
      await phone(token).scan(code.token).expect(200);
      const [right, wrong] = await Promise.all([
        phone(token).approve(code.token, code.matchCode),
        phone(token).approve(code.token, wrongCode(code.matchCode)),
      ]);
      expect(wrong.status).toBe(410);
      const stored = await QrLoginSession.findOne({ tokenHash: hashToken(code.token) }).lean();
      const claim = (await desktop.claim(code.secret)).body.data.status;
      if (right.status === 200) {
        expect(stored.status).toBe('approved');
        expect(claim).toBe('signed-in');
      } else {
        expect(right.status).toBe(410);
        expect(stored.status).toBe('denied');
        expect(claim).toBe('denied');
      }
    }
  });

  test('two approvals at once: one approval, one sign-in', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    const results = await Promise.all([1, 2, 3].map(() => phone(token).approve(code.token, code.matchCode)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 410, 410]);
    const claims = await Promise.all([desktop.claim(code.secret), desktop.claim(code.secret)]);
    expect(claims.map((r) => r.body.data.status).sort()).toEqual(['expired', 'signed-in']);
    expect(await RefreshTokenSession.countDocuments({})).toBe(2); // the phone's and one from the QR code
  });

  test('the asking browser can cancel its own code (leaving the page, or a fresh code)', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    await request(app).post('/api/auth/qr/cancel').set('Origin', CLIENT_URL).send({ secret: code.secret }).expect(200);
    await phone(token).approve(code.token, code.matchCode).expect(410);
    expect((await desktop.claim(code.secret)).body.data).toEqual({ status: 'denied' });
    // The QR token cannot cancel it (only the browser secret), and nonsense is ignored.
    const other = await desktop.create();
    await request(app).post('/api/auth/qr/cancel').set('Origin', CLIENT_URL).send({ secret: other.token }).expect(200);
    await request(app).post('/api/auth/qr/cancel').set('Origin', CLIENT_URL).send({ secret: { $ne: '' } }).expect(200);
    await phone(token).scan(other.token).expect(200);
  });

  test('denying cancels it', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    await phone(token).deny(code.token).expect(200);
    expect((await desktop.claim(code.secret)).body.data).toEqual({ status: 'denied' });
    await phone(token).approve(code.token, code.matchCode).expect(410);
  });

  test('approving needs a scan first; approving near expiry leaves time to collect', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).approve(code.token, code.matchCode).expect(410); // not scanned
    await phone(token).scan(code.token).expect(200);
    await QrLoginSession.updateOne({}, { $set: { expiresAt: new Date(Date.now() + 1000) } });
    await phone(token).approve(code.token, code.matchCode).expect(200);
    const left = (await QrLoginSession.findOne({}).lean()).expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(QR_CLAIM_GRACE_MS - 5000);
    await pause(1200);
    expect((await desktop.claim(code.secret)).body.data.status).toBe('signed-in');
  });
});

describe('refused', () => {
  test('scanning, approving or denying without a sign-in', async () => {
    const code = await desktop.create();
    await request(app).post('/api/auth/qr/scan').send({ token: code.token }).expect(401);
    await request(app).post('/api/auth/qr/approve').send({ token: code.token, code: code.matchCode }).expect(401);
    await request(app).post('/api/auth/qr/deny').send({ token: code.token }).expect(401);
    await phone('not-a-token').scan(code.token).expect(401);
    expect((await desktop.claim(code.secret)).body.data).toEqual({ status: 'waiting' });
  });

  test('an unverified account cannot approve', async () => {
    // Unverified accounts cannot log in; a still-valid access token of an account that is no
    // longer verified is refused too (requireVerified).
    const user = await person('Manish', 5, passwordHash);
    const token = await signIn(user);
    await User.updateOne({ _id: user._id }, { $set: { verified: false } });
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(403);
    await phone(token).approve(code.token, code.matchCode).expect(403);
    const login = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(403);
    expect(await QrLoginSession.countDocuments({ status: 'waiting' })).toBe(1);
  });

  test('another account cannot take over a code someone already scanned', async () => {
    const first = await signedInPhone('Priyanka', 2);
    const second = await signedInPhone('Aadarsh', 3);
    const code = await desktop.create();
    await phone(first.token).scan(code.token).expect(200);
    expect((await phone(second.token).scan(code.token).expect(409)).body.message).toBe('This sign-in code was already scanned by another account.');
    await phone(second.token).approve(code.token, code.matchCode).expect(410);
    await phone(second.token).deny(code.token).expect(410);
    await phone(first.token).approve(code.token, code.matchCode).expect(200);
    const claimed = await desktop.claim(code.secret);
    expect(claimed.body.data.user.id).toBe(String(first.user._id));
  });

  test('the QR token cannot collect a sign-in; only the browser secret can', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    await phone(token).approve(code.token, code.matchCode).expect(200);
    expect((await desktop.claim(code.token)).body.data).toEqual({ status: 'expired' });
    expect((await desktop.claim('x'.repeat(43))).body.data).toEqual({ status: 'expired' });
    expect((await desktop.claim(undefined)).body.data).toEqual({ status: 'expired' });
    await request(app).post('/api/auth/qr/claim').set('Origin', 'https://evil.example').send({ secret: code.secret }).expect(403);
    expect((await desktop.claim(code.secret)).body.data.status).toBe('signed-in');
  });

  test('invalid and expired codes', async () => {
    const { token } = await signedInPhone();
    for (const bad of [undefined, '', 'short', 'x'.repeat(43), { $gt: '' }]) {
      expect((await phone(token).scan(bad).expect(410)).body.message).toBe(EXPIRED);
    }
    const code = await desktop.create();
    await QrLoginSession.updateOne({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await phone(token).scan(code.token).expect(410);
    await phone(token).approve(code.token, code.matchCode).expect(410);
    expect((await desktop.claim(code.secret)).body.data).toEqual({ status: 'expired' });
  });

  test('an approver whose account is gone by the time the desktop collects', async () => {
    const { user, token } = await signedInPhone();
    const code = await desktop.create();
    await phone(token).scan(code.token).expect(200);
    await phone(token).approve(code.token, code.matchCode).expect(200);
    await User.updateOne({ _id: user._id }, { $set: { verified: false } });
    const claimed = await desktop.claim(code.secret);
    expect(claimed.body.data).toEqual({ status: 'expired' });
    expect(cookieOf(claimed)).toBeUndefined();
  });

  test('expired attempts are cleaned up by MongoDB (TTL index on expiresAt)', async () => {
    const indexes = await QrLoginSession.collection.indexes();
    expect(indexes.find((i) => i.key.expiresAt === 1)).toEqual(expect.objectContaining({ expireAfterSeconds: 0 }));
  });
});

describe('the waiting browser (Socket.io "/qr-login")', () => {
  test('hears scanned and approved at once, then collects the sign-in', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    const client = await connected(qrSocket(code.secret));
    const scanned = waitFor(client, 'scanned');
    await phone(token).scan(code.token).expect(200);
    await scanned;
    const approved = waitFor(client, 'approved');
    await phone(token).approve(code.token, code.matchCode).expect(200);
    expect(await approved).toEqual({ status: 'approved' });
    expect((await desktop.claim(code.secret)).body.data.status).toBe('signed-in');
  });

  test('hears denied', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    const client = await connected(qrSocket(code.secret));
    await phone(token).scan(code.token).expect(200);
    const denied = waitFor(client, 'denied');
    await phone(token).deny(code.token).expect(200);
    await denied;
  });

  test('only its own attempt: another browser hears nothing of it', async () => {
    const { token } = await signedInPhone();
    const mine = await desktop.create();
    const other = await desktop.create();
    const otherClient = await connected(qrSocket(other.secret));
    const heard = [];
    otherClient.on('qr:status', (e) => heard.push(e));
    const mineClient = await connected(qrSocket(mine.secret));
    const scanned = waitFor(mineClient, 'scanned');
    await phone(token).scan(mine.token).expect(200);
    await scanned;
    await pause(300);
    expect(heard).toEqual([]);
  });

  test('refused without the browser secret, with the QR token, or once expired or used', async () => {
    const { token } = await signedInPhone();
    const code = await desktop.create();
    const message = 'This sign-in code has expired.';
    expect((await refused(qrSocket(undefined))).message).toBe(message);
    expect((await refused(qrSocket(code.token))).message).toBe(message);
    expect((await refused(qrSocket('x'.repeat(43)))).message).toBe(message);
    await phone(token).scan(code.token).expect(200);
    await phone(token).approve(code.token, code.matchCode).expect(200);
    await desktop.claim(code.secret).expect(200);
    expect((await refused(qrSocket(code.secret))).message).toBe(message);
    const late = await desktop.create();
    await QrLoginSession.updateOne({ secretHash: hashToken(late.secret) }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    expect((await refused(qrSocket(late.secret))).message).toBe(message);
  });

  test('is ended by the server when its code expires', async () => {
    const code = await desktop.create();
    await QrLoginSession.updateOne({ secretHash: hashToken(code.secret) }, { $set: { expiresAt: new Date(Date.now() + 600) } });
    const client = await connected(qrSocket(code.secret));
    const ended = new Promise((resolve) => { client.once('disconnect', resolve); });
    expect(await ended).toBe('io server disconnect');
  });

  test('the main namespace still needs a sign-in (unchanged)', async () => {
    expect((await refused(rt.connect({}))).message).toBe('Your session has ended. Log in again.');
  });
});
