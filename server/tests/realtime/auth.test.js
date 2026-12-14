import { jest } from '@jest/globals';
import { RefreshTokenSession, User } from '../../src/models/index.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { useTestDatabase } from '../setup/database.js';
import {
  CLIENT_URL, SECRET, connected, pause, person, refused, serverSocket, signIn, startRealtimeServer, tokenLike, workspaceOf,
} from './helpers.js';

// Socket.io handshake authentication: the same checks as requireAuth, from auth.token.
process.env.JWT_ACCESS_SECRET = SECRET;
useTestDatabase();
jest.setTimeout(20_000);

const ENDED = 'Your session has ended. Log in again.';
const now = () => Math.floor(Date.now() / 1000);
let passwordHash;
let rt;
let user;
let token;
beforeAll(async () => { passwordHash = await hashPassword('correct-horse-battery-9'); });
beforeEach(async () => {
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  rt = await startRealtimeServer();
  user = await person('Mimansa', 3, passwordHash);
  await workspaceOf(user, 'team-3');
  token = await signIn(user);
});
afterEach(async () => {
  await rt.stop();
  jest.restoreAllMocks();
});

describe('Socket.io handshake', () => {
  test('accepts a valid access token, takes the identity from it, and puts the socket in its own user and session rooms', async () => {
    const client = await connected(rt.connect({ token, userId: '000000000000000000000000' }));
    const socket = await serverSocket(rt.realtime, client);
    expect(socket.data.identity.userId).toBe(String(user._id));
    const { sid } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    expect([...socket.rooms].sort()).toEqual([client.id, `user:${user._id}`, `session:${sid}`].sort());
  });

  test.each([
    ['no auth at all', undefined],
    ['no token', {}],
    ['an empty token', { token: '' }],
    ['a token that is not a string', { token: { $ne: null } }],
    ['a malformed token', { token: 'not.a.jwt' }],
  ])('refuses %s', async (name, auth) => {
    const error = await refused(rt.connect(auth));
    expect(error.message).toBe(ENDED);
    expect(error.data).toEqual({ status: 401 });
    expect(await rt.realtime.io.fetchSockets()).toHaveLength(0);
  });

  test('refuses an expired token, one with the wrong issuer or audience, and one signed with another secret', async () => {
    for (const changes of [{ exp: now() - 5 }, { iss: 'someone-else' }, { aud: 'another-app' }, { secret: 'x'.repeat(48) }]) {
      const error = await refused(rt.connect({ token: tokenLike(token, changes) }));
      expect(error.message).toBe(ENDED);
    }
  });

  test('refuses a sign-in that has been revoked (for example by logging out)', async () => {
    await RefreshTokenSession.updateMany({}, { revokedAt: new Date() });
    expect((await refused(rt.connect({ token }))).message).toBe(ENDED);
  });

  test('refuses a deleted account and an unverified one', async () => {
    await User.updateOne({ _id: user._id }, { verified: false });
    const unverified = await refused(rt.connect({ token }));
    expect(unverified.message).toBe('Verify your email before continuing.');
    expect(unverified.data).toEqual({ status: 403 });
    await User.deleteOne({ _id: user._id });
    expect((await refused(rt.connect({ token }))).message).toBe(ENDED);
  });

  test('a database failure while checking is refused without details', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(User, 'findById').mockRejectedValueOnce(new Error('connection reset at 10.0.0.5'));
    const error = await refused(rt.connect({ token }));
    expect(error.message).toBe('Could not check your session. Try again.');
    expect(error.data).toEqual({ status: 500 });
  });

  test('works over HTTP long-polling too, with CORS for the frontend and credentials', async () => {
    const response = await fetch(`${rt.url}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: CLIENT_URL } });
    expect(response.headers.get('access-control-allow-origin')).toBe(CLIENT_URL);
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
    await connected(rt.connect({ token }, { transports: ['polling'] }));
  });

  test('the HTTP API keeps working on the same server', async () => {
    await connected(rt.connect({ token }));
    const response = await fetch(`${rt.url}/api/health`);
    expect(response.status).toBe(200);
  });

  test('a disconnected client can sign in to a new connection', async () => {
    const first = await connected(rt.connect({ token }));
    first.disconnect();
    await pause(100);
    await connected(rt.connect({ token }));
    expect(await rt.realtime.io.fetchSockets()).toHaveLength(1);
  });
});

describe('token expiry', () => {
  test('the server ends the connection when the access token expires', async () => {
    const client = await connected(rt.connect({ token: tokenLike(token, { exp: now() + 2 }) }));
    const reason = await new Promise((resolve) => { client.once('disconnect', resolve); });
    expect(reason).toBe('io server disconnect'); // the client then refreshes and reconnects
    await pause(50);
    expect(rt.realtime.expiryTimers.size).toBe(0);
  });

  test("each connection's expiry timer is cleared when it disconnects", async () => {
    const a = await connected(rt.connect({ token }));
    const b = await connected(rt.connect({ token }));
    expect(rt.realtime.expiryTimers.size).toBe(2);
    a.disconnect();
    await pause(100);
    expect(rt.realtime.expiryTimers.size).toBe(1);
    b.disconnect();
    await pause(100);
    expect(rt.realtime.expiryTimers.size).toBe(0);
  });

  test('closing the real-time server ends every connection and clears every timer', async () => {
    const client = await connected(rt.connect({ token }));
    const gone = new Promise((resolve) => { client.once('disconnect', resolve); });
    await rt.realtime.close();
    await gone;
    await pause(50);
    expect(rt.realtime.expiryTimers.size).toBe(0);
  });
});
