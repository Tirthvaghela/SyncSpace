import { Invitation, LoginAttempt, MutationRecord, PasswordResetToken, RefreshTokenSession, VerificationToken } from '../../src/models/index.js';
import { MUTATION_RECORD_TTL_MS } from '../../src/models/MutationRecord.js';
import { createToken, hashToken } from '../../src/utils/tokenHash.js';
import { id, indexes, invalidPaths, useTestDatabase } from '../setup/database.js';

useTestDatabase();

const HOUR = 60 * 60 * 1000;
const inAnHour = () => new Date(Date.now() + HOUR);
const anHourAgo = () => new Date(Date.now() - HOUR);
const ttl = async (model) => (await indexes(model)).find((index) => index.expireAfterSeconds !== undefined);

describe('token hashing', () => {
  test('creates long random tokens and stores only a SHA-256 hash', () => {
    const token = createToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(createToken()).not.toBe(token);
    expect(hashToken(token)).toMatch(/^[a-f0-9]{64}$/);
    expect(hashToken(token)).toBe(hashToken(token));
  });
});

describe('Invitation', () => {
  const data = (overrides) => ({ tokenHash: hashToken(createToken()), workspace: id(), inviter: id(), email: 'qa.intern@weintern.example', role: 'member', expiresAt: inAnHour(), ...overrides });

  test('requires its fields and starts pending', async () => {
    expect(await invalidPaths(new Invitation({}))).toEqual({
      tokenHash: 'required', workspace: 'required', inviter: 'required', email: 'required', role: 'required', expiresAt: 'required',
    });
    expect(new Invitation(data()).status).toBe('pending');
  });

  test('refuses a raw token', async () => {
    expect(await invalidPaths(new Invitation(data({ tokenHash: createToken() })))).toEqual({ tokenHash: 'regexp' });
  });

  test('cannot invite someone as Owner', async () => {
    expect(await invalidPaths(new Invitation(data({ role: 'owner' })))).toEqual({ role: 'enum' });
    expect(await invalidPaths(new Invitation(data({ status: 'expired' })))).toEqual({ status: 'enum' });
  });

  test('is usable only while pending and before it expires', () => {
    expect(new Invitation(data()).isUsable()).toBe(true);
    expect(new Invitation(data({ expiresAt: anHourAgo() })).isUsable()).toBe(false);
    expect(new Invitation(data({ status: 'accepted' })).isUsable()).toBe(false);
    expect(new Invitation(data({ status: 'revoked' })).isUsable()).toBe(false);
  });

  test('is found by the hash of its token, and the hash is unique and hidden', async () => {
    const token = createToken();
    await Invitation.create(data({ tokenHash: hashToken(token) }));
    const found = await Invitation.findOne({ tokenHash: hashToken(token) });
    expect(found.tokenHash).toBeUndefined();
    await expect(Invitation.create(data({ tokenHash: hashToken(token) }))).rejects.toMatchObject({ code: 11000 });
  });

  test('expires through a TTL index', async () => {
    expect(await ttl(Invitation)).toMatchObject({ key: { expiresAt: 1 }, expireAfterSeconds: 0 });
  });
});

describe.each([['VerificationToken', VerificationToken], ['PasswordResetToken', PasswordResetToken]])('%s', (name, Model) => {
  test('requires a user, a hashed token and an expiry', async () => {
    expect(await invalidPaths(new Model({}))).toEqual({ user: 'required', tokenHash: 'required', expiresAt: 'required' });
    expect(await invalidPaths(new Model({ user: id(), tokenHash: createToken(), expiresAt: inAnHour() }))).toEqual({ tokenHash: 'regexp' });
  });

  test('is usable only before it expires, and expires through a TTL index', async () => {
    expect(new Model({ user: id(), tokenHash: hashToken('x'), expiresAt: inAnHour() }).isUsable()).toBe(true);
    expect(new Model({ user: id(), tokenHash: hashToken('x'), expiresAt: anHourAgo() }).isUsable()).toBe(false);
    expect(await ttl(Model)).toMatchObject({ key: { expiresAt: 1 }, expireAfterSeconds: 0 });
  });

  test('keeps token hashes unique', async () => {
    await Model.create({ user: id(), tokenHash: hashToken('same'), expiresAt: inAnHour() });
    await expect(Model.create({ user: id(), tokenHash: hashToken('same'), expiresAt: inAnHour() })).rejects.toMatchObject({ code: 11000 });
  });
});

describe('RefreshTokenSession', () => {
  const data = (overrides) => ({ user: id(), family: createToken(), tokenHash: hashToken(createToken()), expiresAt: inAnHour(), ...overrides });

  test('requires its fields and refuses raw tokens', async () => {
    expect(await invalidPaths(new RefreshTokenSession({}))).toEqual({ user: 'required', family: 'required', tokenHash: 'required', expiresAt: 'required' });
    expect(await invalidPaths(new RefreshTokenSession(data({ tokenHash: createToken() })))).toEqual({ tokenHash: 'regexp' });
  });

  test('can record rotation and revocation, which make a token unusable', async () => {
    const first = await RefreshTokenSession.create(data());
    expect(first.isUsable()).toBe(true);
    const second = await RefreshTokenSession.create(data({ user: first.user, family: first.family }));
    first.replacedBy = second._id;
    await first.save();
    expect(first.isUsable()).toBe(false); // presenting it again is reuse
    expect(await RefreshTokenSession.countDocuments({ family: first.family })).toBe(2);
    expect(new RefreshTokenSession(data({ revokedAt: new Date() })).isUsable()).toBe(false);
    expect(new RefreshTokenSession(data({ expiresAt: anHourAgo() })).isUsable()).toBe(false);
  });

  test('has unique hashes, family and user lookups, and a TTL', async () => {
    expect(await indexes(RefreshTokenSession)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { tokenHash: 1 }, unique: true }),
      expect.objectContaining({ key: { family: 1 } }),
      expect.objectContaining({ key: { user: 1 } }),
      expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
    ]));
  });
});

describe('MutationRecord', () => {
  const data = (overrides) => ({ user: id(), clientMutationId: 'm_0b6f8d0e-6a55-4e21-9a3a-7d1e1c0b8f11', requestHash: hashToken('PATCH /cards/TND-152/move {}'), status: 200, body: { version: 3 }, ...overrides });

  test('requires its fields and only stores successful results', async () => {
    expect(await invalidPaths(new MutationRecord({}))).toEqual({ user: 'required', clientMutationId: 'required', requestHash: 'required', status: 'required' });
    expect(await invalidPaths(new MutationRecord(data({ status: 409 })))).toEqual({ status: 'max' });
    expect(await invalidPaths(new MutationRecord(data({ clientMutationId: 'has spaces' })))).toEqual({ clientMutationId: 'regexp' });
  });

  test('is unique per person and clientMutationId', async () => {
    const user = id();
    await MutationRecord.create(data({ user }));
    await expect(MutationRecord.create(data({ user }))).rejects.toMatchObject({ code: 11000 });
    await MutationRecord.create(data()); // the same id from someone else is fine
    expect(await MutationRecord.countDocuments()).toBe(2);
  });

  test('keeps the original body, even an empty one', async () => {
    const saved = await MutationRecord.create(data({ body: {} }));
    expect((await MutationRecord.findById(saved._id)).body).toEqual({});
  });

  test('expires after 24 hours through a TTL index', async () => {
    const record = new MutationRecord(data());
    expect(record.expiresAt.getTime() - Date.now()).toBeGreaterThan(MUTATION_RECORD_TTL_MS - 5000);
    expect(record.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(MUTATION_RECORD_TTL_MS);
    expect(await ttl(MutationRecord)).toMatchObject({ key: { expiresAt: 1 }, expireAfterSeconds: 0 });
    expect(await indexes(MutationRecord)).toEqual(expect.arrayContaining([expect.objectContaining({ key: { user: 1, clientMutationId: 1 }, unique: true })]));
  });
});

describe('LoginAttempt', () => {
  test('is one record per normalised email, with an expiry', async () => {
    expect(await invalidPaths(new LoginAttempt({}))).toEqual({ email: 'required', expiresAt: 'required' });
    await LoginAttempt.create({ email: 'Mimansa@team3.dev', expiresAt: inAnHour() });
    await expect(LoginAttempt.create({ email: 'mimansa@TEAM3.dev', expiresAt: inAnHour() })).rejects.toMatchObject({ code: 11000 });
    expect(await ttl(LoginAttempt)).toMatchObject({ key: { expiresAt: 1 }, expireAfterSeconds: 0 });
  });

  test('reports a lock only until it ends', () => {
    expect(new LoginAttempt({ email: 'a@b.co', expiresAt: inAnHour(), lockedUntil: inAnHour() }).isLocked()).toBe(true);
    expect(new LoginAttempt({ email: 'a@b.co', expiresAt: inAnHour(), lockedUntil: anHourAgo() }).isLocked()).toBe(false);
    expect(new LoginAttempt({ email: 'a@b.co', expiresAt: inAnHour() }).isLocked()).toBe(false);
  });
});
