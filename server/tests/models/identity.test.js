import { Membership, User, Workspace } from '../../src/models/index.js';
import { id, indexes, invalidPaths, PASSWORD_HASH, useTestDatabase } from '../setup/database.js';

useTestDatabase();

const userData = (overrides) => ({
  name: 'Mimansa Narendra Patle', firstName: 'Mimansa', initials: 'MP', email: 'mimansa@team3.dev',
  passwordHash: PASSWORD_HASH, color: 'var(--user-4)', ...overrides,
});

describe('User', () => {
  test('requires its fields', async () => {
    expect(await invalidPaths(new User({}))).toEqual({
      name: 'required', firstName: 'required', initials: 'required', email: 'required', passwordHash: 'required', color: 'required',
    });
  });

  test('normalises the email and applies defaults that match the frontend', async () => {
    const user = await User.create(userData({ email: '  Mimansa@Team3.DEV ' }));
    expect(user.email).toBe('mimansa@team3.dev');
    expect(user.verified).toBe(false);
    expect(user.activeWorkspace).toBeNull();
    expect(user.notificationPreferences.toObject()).toEqual({
      mention: { inApp: true, email: true }, assignment: { inApp: true, email: true }, due: { inApp: true, email: false },
      comment: { inApp: true, email: false }, role: { inApp: true, email: true },
    });
  });

  test('refuses a plain password and hides the hash by default', async () => {
    expect(await invalidPaths(new User(userData({ passwordHash: 'syncspace-demo-password-that-is-long-enough-to-pass-length-checks' }))))
      .toEqual({ passwordHash: 'user defined' });
    expect(await invalidPaths(new User(userData({ passwordHash: `$argon2id$v=19$m=65536,t=3,p=4$${'b'.repeat(60)}` })))).toEqual({});
    await User.create(userData());
    expect((await User.findOne({ email: 'mimansa@team3.dev' })).passwordHash).toBeUndefined();
    expect((await User.findOne({ email: 'mimansa@team3.dev' }).select('+passwordHash')).passwordHash).toBe(PASSWORD_HASH);
  });

  test('accepts only the eight colour tokens', async () => {
    expect(await invalidPaths(new User(userData({ color: '#FF7A45' })))).toEqual({ color: 'enum' });
    expect(await invalidPaths(new User(userData({ color: 'var(--user-9)' })))).toEqual({ color: 'enum' });
    expect(await invalidPaths(new User(userData({ color: 'var(--user-8)' })))).toEqual({});
  });

  test('refuses a bad email and limits lengths', async () => {
    expect(await invalidPaths(new User(userData({ email: 'mimansa@team3', name: 'x'.repeat(81), initials: 'ABCD' }))))
      .toEqual({ email: 'regexp', name: 'maxlength', initials: 'maxlength' });
  });

  test('keeps emails unique, whatever their case', async () => {
    await User.create(userData());
    await expect(User.create(userData({ email: 'MIMANSA@team3.dev' }))).rejects.toMatchObject({ code: 11000 });
  });
});

describe('Workspace', () => {
  const data = (overrides) => ({ name: 'Team 3 · Weintern', slug: 'team-3', badge: 't3', owner: id(), ...overrides });

  test('requires its fields and stores the badge in capitals', async () => {
    expect(await invalidPaths(new Workspace({}))).toEqual({ name: 'required', slug: 'required', badge: 'required', owner: 'required' });
    expect((await Workspace.create(data())).badge).toBe('T3');
  });

  test('accepts only URL-safe slugs and keeps them unique', async () => {
    for (const slug of ['Team 3', 'team--3', '-team', 'team_3']) {
      expect(await invalidPaths(new Workspace(data({ slug })))).toHaveProperty('slug');
    }
    await Workspace.create(data());
    await expect(Workspace.create(data({ name: 'Other' }))).rejects.toMatchObject({ code: 11000 });
  });
});

describe('Membership', () => {
  test.each(['owner', 'admin', 'member', 'viewer'])('accepts the %s role', async (role) => {
    expect(await invalidPaths(new Membership({ user: id(), workspace: id(), role }))).toEqual({});
  });

  test.each(['Owner', 'guest', 'superadmin', ''])('refuses the role %p', async (role) => {
    expect(await invalidPaths(new Membership({ user: id(), workspace: id(), role }))).toHaveProperty('role');
  });

  test('requires a user and a workspace', async () => {
    expect(await invalidPaths(new Membership({ role: 'member' }))).toEqual({ user: 'required', workspace: 'required' });
  });

  test('allows one membership per user and workspace, and many workspaces per user', async () => {
    const user = id();
    await Membership.create({ user, workspace: id(), role: 'member' });
    await Membership.create({ user, workspace: id(), role: 'owner' });
    const workspace = id();
    await Membership.create({ user, workspace, role: 'viewer' });
    await expect(Membership.create({ user, workspace, role: 'admin' })).rejects.toMatchObject({ code: 11000 });
    expect(await Membership.countDocuments({ user })).toBe(3);
  });

  test('has its indexes', async () => {
    expect(await indexes(Membership)).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { user: 1, workspace: 1 }, unique: true }),
      expect.objectContaining({ key: { workspace: 1, role: 1 } }),
    ]));
  });
});
