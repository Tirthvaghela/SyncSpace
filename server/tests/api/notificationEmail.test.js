import { jest } from '@jest/globals';
import request from 'supertest';
import app from '../../src/app.js';
import { rateLimitStores } from '../../src/middleware/rateLimiter.js';
import { ActivityLog, Board, Card, Comment, List, Membership, MutationRecord, Notification, User, Workspace } from '../../src/models/index.js';
import { hashPassword } from '../../src/services/auth/passwords.js';
import { outbox } from '../../src/services/email/emailService.js';
import { EMAIL_TYPES, emailNotifications } from '../../src/services/notificationEmail.js';
import { useTestDatabase } from '../setup/database.js';

// Email for assignment and mention notifications (src/services/notificationEmail.js). The test
// database is a standalone server, so writes take the path without transactions
// (notificationEmailTransactions.test.js covers the other one). In tests the transport keeps
// emails in memory (`outbox`); nothing is ever sent.
const PASSWORD = 'correct-horse-battery-9';
const CLIENT_URL = 'http://localhost:5173'; // tests/setup/testEnv.js
process.env.JWT_ACCESS_SECRET = 'test-only-secret-that-is-at-least-32-characters-long';
useTestDatabase();
jest.setTimeout(30_000);

let passwordHash;
let seq = 0;
const mid = () => { seq += 1; return `m_mail_${seq}`; };
const cid = () => { seq += 1; return `c_mail_${seq}`; };
let errors;
beforeAll(async () => { passwordHash = await hashPassword(PASSWORD); });
beforeEach(async () => {
  outbox.length = 0;
  await Promise.all(rateLimitStores.map((store) => store.resetAll()));
  errors = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); });

let colour = 0;
const person = (first, extra = {}) => User.create({
  name: `${first} Test`, firstName: first, initials: `${first[0]}T`, email: `${first.toLowerCase()}@team3.dev`,
  passwordHash, color: `var(--user-${(colour++ % 8) + 1})`, verified: true, ...extra,
});
const signIn = async (user) => (await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200)).body.data.accessToken;
const authed = (call, token) => call.set('Authorization', `Bearer ${token}`);
const api = {
  editCard: (token, cardId, changes, clientMutationId = mid()) => authed(request(app).patch(`/api/cards/${cardId}`), token).send({ changes, clientMutationId }),
  comment: (token, cardId, body) => authed(request(app).post(`/api/cards/${cardId}/comments`), token).send({ id: cid(), reply: false, clientMutationId: mid(), ...body }),
  editComment: (token, id, text, clientMutationId = mid()) => authed(request(app).patch(`/api/comments/${id}`), token).send({ text, clientMutationId }),
  prefs: (token, preferences) => authed(request(app).put('/api/notifications/preferences'), token).send(preferences),
  role: (token, userId, role) => authed(request(app).patch(`/api/workspace/members/${userId}`), token).send({ role, clientMutationId: mid() }),
  ask: (token, page) => authed(request(app).post('/api/access-requests'), token).send({ page }),
};
const id = (user) => String(user._id);
// Every type on in both channels, then the given changes.
const prefsWith = (changes = {}) => {
  const all = Object.fromEntries(['mention', 'assignment', 'due', 'comment', 'role'].map((type) => [type, { inApp: true, email: true }]));
  for (const [type, value] of Object.entries(changes)) all[type] = { ...all[type], ...value };
  return all;
};
const recipients = () => outbox.map((m) => m.to).sort();

// Owner, admin, two members and two Viewers in one workspace; the board is shared with Vera only.
// An outsider called Mimansa too, in a workspace of their own. The card has no assignees.
async function team() {
  const [owner, admin, member, priyanka, viewer, vera] = await Promise.all(
    ['Tirth', 'Aadarsh', 'Mimansa', 'Priyanka', 'Manish', 'Vera'].map((first) => person(first)),
  );
  const outsider = await person('Mimansa', { email: 'mimansa@elsewhere.dev' });
  const workspace = await Workspace.create({ name: 'Team 3', slug: 'team-3', badge: 'T3', owner: owner._id });
  for (const [user, role] of [[owner, 'owner'], [admin, 'admin'], [member, 'member'], [priyanka, 'member'], [viewer, 'viewer'], [vera, 'viewer']]) {
    await Membership.create({ user: user._id, workspace: workspace._id, role });
    await User.updateOne({ _id: user._id }, { activeWorkspace: workspace._id });
  }
  const elsewhere = await Workspace.create({ name: 'Elsewhere', slug: 'elsewhere', badge: 'EL', owner: outsider._id });
  await Membership.create({ user: outsider._id, workspace: elsewhere._id, role: 'owner' });
  await User.updateOne({ _id: outsider._id }, { activeWorkspace: elsewhere._id });

  const board = await Board.create({ workspace: workspace._id, name: 'Sprint 14', viewers: [vera._id] });
  const todo = await List.create({ board: board._id, name: 'To do', position: 1 });
  const card = await Card.create({ displayId: 'TND-7', board: board._id, list: todo._id, position: 1, title: 'Fix the login page' });
  const people = { owner, admin, member, priyanka, viewer, vera, outsider };
  const tokens = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([key, user]) => [key, await signIn(user)])));
  outbox.length = 0;
  return { ...people, workspace, board, todo, card, tokens };
}
const cardUrl = (t) => `${CLIENT_URL}/b/${t.board._id}/c/TND-7`;

// Nothing in an email that could sign someone in or reveal a secret.
function expectNoSecrets(message) {
  const all = `${message.subject}\n${message.text}`;
  expect(all).not.toMatch(/eyJ[\w-]+\.[\w-]+/); // a JWT
  expect(all).not.toMatch(/token|password|secret|\$2b\$|Bearer/i);
  expect(all).not.toContain(process.env.JWT_ACCESS_SECRET);
  expect(all).not.toMatch(/\/(verify|reset|invite)\b/);
}

// ---------------------------------------------------------------------------------------------

describe('assignment emails', () => {
  test('each new assignee is emailed once, with the card, the board, who assigned them and a link to the card', async () => {
    const t = await team();
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member), id(t.priyanka)] }).expect(200);
    expect(recipients()).toEqual(['mimansa@team3.dev', 'priyanka@team3.dev']);
    const message = outbox.find((m) => m.to === 'mimansa@team3.dev');
    expect(message).toEqual({
      to: 'mimansa@team3.dev',
      subject: 'Tirth Test assigned you TND-7 on SyncSpace',
      text: `Hi Mimansa,\n\nTirth Test assigned you TND-7, "Fix the login page", on the board Sprint 14.\n\nOpen the card:\n${cardUrl(t)}\n\nYou can turn these emails off in SyncSpace, under Inbox → Notify me.\n`,
      html: expect.stringContaining(`<a href="${cardUrl(t)}"`), // the same link, as a button (layout.js)
      sentAt: expect.any(String),
    });
    for (const m of outbox) expectNoSecrets(m);
    // The in-app notifications are unchanged by email.
    expect(await Notification.countDocuments({ type: 'assignment' })).toBe(2);
  });

  test('only people newly assigned: someone already assigned, or removed, gets nothing', async () => {
    const t = await team();
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }).expect(200);
    outbox.length = 0;
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member), id(t.priyanka)] }).expect(200);
    expect(recipients()).toEqual(['priyanka@team3.dev']);
    outbox.length = 0;
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [] }).expect(200);
    await api.editCard(t.tokens.owner, 'TND-7', { title: 'Renamed' }).expect(200);
    expect(outbox).toEqual([]);
  });

  test('no email when the assignee turned assignment emails off; the in-app notification still arrives', async () => {
    const t = await team();
    await api.prefs(t.tokens.member, prefsWith({ assignment: { email: false } })).expect(200);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member), id(t.priyanka)] }).expect(200);
    expect(recipients()).toEqual(['priyanka@team3.dev']);
    expect(await Notification.countDocuments({ recipient: t.member._id, type: 'assignment' })).toBe(1);
  });

  test('no email when the in-app channel is off: there is no notification to send', async () => {
    const t = await team();
    await api.prefs(t.tokens.member, prefsWith({ assignment: { inApp: false, email: true } })).expect(200);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }).expect(200);
    expect(outbox).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  test('never to the person making the change', async () => {
    const t = await team();
    await api.editCard(t.tokens.admin, 'TND-7', { assigneeIds: [id(t.admin), id(t.member)] }).expect(200);
    expect(recipients()).toEqual(['mimansa@team3.dev']);
    expect(outbox[0].subject).toBe('Aadarsh Test assigned you TND-7 on SyncSpace');
  });

  test('a Viewer only when the board is shared with them', async () => {
    const t = await team();
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.viewer), id(t.vera)] }).expect(200);
    expect(recipients()).toEqual(['vera@team3.dev']);
  });

  test('a new card (assigned to its creator) sends nothing', async () => {
    const t = await team();
    await authed(request(app).post(`/api/boards/${t.board._id}/cards`), t.tokens.owner).send({ listId: String(t.todo._id), title: 'New', position: 1, clientMutationId: mid() }).expect(201);
    expect(outbox).toEqual([]);
  });
});

describe('mention emails', () => {
  test('the mentioned person is emailed with who mentioned them, the comment and a link to the card', async () => {
    const t = await team();
    await api.comment(t.tokens.owner, 'TND-7', { text: '@Priyanka can you check\nthe second step?' }).expect(200);
    expect(outbox).toEqual([{
      to: 'priyanka@team3.dev',
      subject: 'Tirth Test mentioned you on TND-7 on SyncSpace',
      text: `Hi Priyanka,\n\nTirth Test mentioned you in a comment on TND-7, "Fix the login page", on the board Sprint 14:\n\n> @Priyanka can you check\n> the second step?\n\nOpen the card:\n${cardUrl(t)}\n\nYou can turn these emails off in SyncSpace, under Inbox → Notify me.\n`,
      html: expect.stringContaining(`<a href="${cardUrl(t)}"`), // the same link, as a button (layout.js)
      sentAt: expect.any(String),
    }]);
    expectNoSecrets(outbox[0]);
  });

  test('a long comment is shortened in the email', async () => {
    const t = await team();
    await api.comment(t.tokens.owner, 'TND-7', { text: `@Priyanka ${'x'.repeat(1200)}` }).expect(200);
    const quote = outbox[0].text.split('\n').find((line) => line.startsWith('> '));
    expect(quote).toHaveLength(2 + 500);
    expect(quote.endsWith('…')).toBe(true);
  });

  test('no email when the person turned mention emails off; the in-app notification still arrives', async () => {
    const t = await team();
    await api.prefs(t.tokens.priyanka, prefsWith({ mention: { email: false } })).expect(200);
    await api.comment(t.tokens.owner, 'TND-7', { text: '@Priyanka and @Aadarsh' }).expect(200);
    expect(recipients()).toEqual(['aadarsh@team3.dev']);
    expect(await Notification.countDocuments({ recipient: t.priyanka._id, type: 'mention' })).toBe(1);
  });

  test('never the author mentioning themselves, nor someone who may not open the board', async () => {
    const t = await team();
    // Tirth is the author; Manish is a Viewer the board is not shared with; one Mimansa is a
    // member, the other is in another workspace; Vera is a Viewer it is shared with.
    await api.comment(t.tokens.owner, 'TND-7', { text: '@Tirth @Manish @Mimansa @Vera @Nobody' }).expect(200);
    expect(recipients()).toEqual(['mimansa@team3.dev', 'vera@team3.dev']);
  });

  test('a comment by an assignee that mentions nobody sends no email ("commented on" is in-app only)', async () => {
    const t = await team();
    await Card.updateOne({ _id: t.card._id }, { assignees: [t.member._id, t.priyanka._id] });
    await api.prefs(t.tokens.priyanka, prefsWith()).expect(200); // comment emails on: still none
    const { body } = await api.comment(t.tokens.member, 'TND-7', { text: 'Done' }).expect(200);
    expect(body.data.mentioned).toEqual([]);
    expect(await Notification.countDocuments({ type: 'comment' })).toBe(1);
    expect(outbox).toEqual([]);
    // Mentioned and assigned: one mention email, no other.
    await api.comment(t.tokens.member, 'TND-7', { text: '@Priyanka look' }).expect(200);
    expect(outbox.map((m) => [m.to, m.subject])).toEqual([['priyanka@team3.dev', 'Mimansa Test mentioned you on TND-7 on SyncSpace']]);
  });

  test('an edit emails only people newly mentioned; the same mention again sends nothing', async () => {
    const t = await team();
    const { body } = await api.comment(t.tokens.owner, 'TND-7', { text: '@Priyanka hi' }).expect(200);
    outbox.length = 0;
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Priyanka hi again').expect(200);
    expect(outbox).toEqual([]);
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Priyanka and @Aadarsh').expect(200);
    expect(recipients()).toEqual(['aadarsh@team3.dev']);
    expect(outbox[0].text).toContain('> @Priyanka and @Aadarsh');
  });
});

describe('preferences that were never saved, or are not booleans', () => {
  test.each([
    ['never stored', { $unset: { 'notificationPreferences.assignment.email': '', 'notificationPreferences.mention.email': '' } }],
    ['not a boolean', { $set: { 'notificationPreferences.assignment.email': 'no', 'notificationPreferences.mention.email': 0 } }],
    ['the whole object missing', { $unset: { notificationPreferences: '' } }],
  ])('%s: the default applies, which is on for both types (as GET /notifications/preferences shows)', async (_, change) => {
    const t = await team();
    await User.collection.updateOne({ _id: t.member._id }, change); // around Mongoose, as old or damaged data
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }).expect(200);
    await api.comment(t.tokens.owner, 'TND-7', { text: '@Mimansa hi' }).expect(200);
    expect(outbox.map((m) => [m.to, m.subject.split(' ')[2]])).toEqual([['mimansa@team3.dev', 'mentioned'], ['mimansa@team3.dev', 'assigned']]);
    const shown = (await authed(request(app).get('/api/notifications/preferences'), t.tokens.member).expect(200)).body.data;
    expect([shown.assignment.email, shown.mention.email]).toEqual([true, true]);
  });
});

describe('other notifications send no email', () => {
  test('a role change and an access request (role notifications), with every email preference on', async () => {
    const t = await team();
    for (const key of ['owner', 'member']) await api.prefs(t.tokens[key], prefsWith()).expect(200);
    await api.role(t.tokens.owner, id(t.member), 'admin').expect(200);
    await api.ask(t.tokens.viewer, 'Members').expect(200);
    expect(await Notification.countDocuments({ type: 'role' })).toBe(2);
    expect(outbox).toEqual([]);
  });

  test('only assignment, mention and due-date reminders (Phase 18) are email types', () => {
    expect(EMAIL_TYPES).toEqual(['assignment', 'mention', 'due']);
  });
});

describe('refused, failed and repeated writes', () => {
  test('refused changes send nothing', async () => {
    const t = await team();
    await api.editCard(t.tokens.viewer, 'TND-7', { assigneeIds: [id(t.member)] }).expect(403);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.outsider)] }).expect(400);
    await api.editCard(t.tokens.outsider, 'TND-7', { assigneeIds: [id(t.member)] }).expect(404);
    await api.comment(t.tokens.vera, 'TND-7', { text: '@Mimansa' }).expect(403);
    await api.comment(t.tokens.owner, 'TND-8', { text: '@Mimansa' }).expect(404);
    expect(outbox).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
  });

  const failing = (model, method) => jest.spyOn(model, method).mockRejectedValueOnce(new Error('disk full'));
  test.each([
    ['the activity entry', () => failing(ActivityLog, 'insertMany')],
    ['the notification', () => failing(Notification, 'insertMany')],
    ['the repeat record, after the notification is written', () => failing(MutationRecord, 'updateOne')],
  ])('assignment: %s fails → 500, no email; the retry sends exactly one', async (_, fail) => {
    const t = await team();
    const clientMutationId = mid();
    fail();
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }, clientMutationId).expect(500);
    expect(outbox).toEqual([]);
    expect(await Notification.countDocuments()).toBe(0);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }, clientMutationId).expect(200);
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }, clientMutationId).expect(200); // a repeat
    expect(recipients()).toEqual(['mimansa@team3.dev']);
  });

  test.each([
    ['the notification', () => failing(Notification, 'insertMany')],
    ['the repeat record, after the notification is written', () => failing(MutationRecord, 'updateOne')],
  ])('mention: %s fails → 500, no email; the retry sends exactly one', async (_, fail) => {
    const t = await team();
    const body = { id: cid(), text: '@Priyanka hi', clientMutationId: mid() };
    fail();
    await api.comment(t.tokens.owner, 'TND-7', body).expect(500);
    expect(outbox).toEqual([]);
    await api.comment(t.tokens.owner, 'TND-7', body).expect(200);
    await api.comment(t.tokens.owner, 'TND-7', body).expect(200);
    expect(recipients()).toEqual(['priyanka@team3.dev']);
    expect(await Comment.countDocuments()).toBe(1);
  });

  test('a comment edit that fails sends nothing; its repeat after success sends nothing again', async () => {
    const t = await team();
    const { body } = await api.comment(t.tokens.owner, 'TND-7', { text: 'hi' }).expect(200);
    const clientMutationId = mid();
    failing(MutationRecord, 'updateOne');
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Priyanka', clientMutationId).expect(500);
    expect(outbox).toEqual([]);
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Priyanka', clientMutationId).expect(200);
    await api.editComment(t.tokens.owner, body.data.comment.id, '@Priyanka', clientMutationId).expect(200);
    expect(recipients()).toEqual(['priyanka@team3.dev']);
  });

  test('the same request sent twice at once: one email', async () => {
    const t = await team();
    const clientMutationId = mid();
    const [a, b] = await Promise.all([1, 2].map(() => api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }, clientMutationId).then((r) => r)));
    expect([a.status, b.status].sort()).toEqual(expect.arrayContaining([200]));
    expect(await Notification.countDocuments()).toBe(1);
    expect(recipients()).toEqual(['mimansa@team3.dev']);
  });
});

describe('access checked again when sending', () => {
  // The email step's own lookups (people by email address, cards by title) start together, the
  // moment just before sending. The change runs once, at the first of them, and every one of
  // them waits for it to finish, so each reads the data as it is after the change.
  const beforeSending = (change) => {
    let changed;
    // One promise for all of them: a Mongoose query awaited twice would run twice (and fail).
    const once = () => { changed ??= Promise.resolve().then(change); return changed; };
    for (const [model, field] of [[User, 'email'], [Card, 'title']]) {
      const find = model.find.bind(model);
      jest.spyOn(model, 'find').mockImplementation(async (filter, projection, ...rest) => {
        if (projection?.[field]) await once();
        return find(filter, projection, ...rest);
      });
    }
  };

  test.each([
    ['removed from the workspace', (t) => Membership.deleteOne({ user: t.member._id })],
    ['made a Viewer of a board not shared with them', (t) => Membership.updateOne({ user: t.member._id }, { role: 'viewer' })],
    ['in another workspace now', (t) => User.updateOne({ _id: t.member._id }, { activeWorkspace: t.outsider.activeWorkspace })],
    ['no longer verified', (t) => User.updateOne({ _id: t.member._id }, { verified: false })],
    ['email turned off since', (t) => User.updateOne({ _id: t.member._id }, { 'notificationPreferences.assignment.email': false })],
    ['the card deleted since', (t) => Card.deleteOne({ _id: t.card._id })],
  ])('%s after the write: the notification stays, no email is sent, the change still succeeds', async (_, change) => {
    const t = await team();
    t.outsider = await User.findById(t.outsider._id);
    beforeSending(() => change(t));
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member), id(t.priyanka)] }).expect(200);
    if (_ === 'the card deleted since') expect(outbox).toEqual([]);
    else expect(recipients()).toEqual(['priyanka@team3.dev']);
    expect(await Notification.countDocuments({ recipient: t.member._id })).toBe(1);
  });
});

describe('delivery', () => {
  test('a lookup that fails is logged and the change still succeeds', async () => {
    const t = await team();
    jest.spyOn(Board, 'find').mockRejectedValueOnce(new Error('connection reset'));
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }).expect(200);
    expect(outbox).toEqual([]);
    expect(errors).toHaveBeenCalledWith('Could not send notification emails: connection reset');
    expect((await Card.findById(t.card._id)).assignees.map(String)).toEqual([id(t.member)]);
  });

  test('a transport that fails is logged with a masked address, and the change still succeeds', async () => {
    const t = await team();
    jest.spyOn(outbox, 'unshift').mockImplementationOnce(() => { throw new Error('out of memory'); });
    await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }).expect(200);
    await new Promise((resolve) => { setImmediate(resolve); }); // the background rejection is handled
    expect(errors).toHaveBeenCalledWith('Email "Tirth Test assigned you TND-7 on SyncSpace" to m***@team3.dev failed: Unexpected error.');
    expect(errors.mock.calls.flat().join('\n')).not.toContain('mimansa@team3.dev');
    expect(await Notification.countDocuments()).toBe(1);
  });

  describe('in production, through Resend (fetch is stubbed; nothing leaves this machine)', () => {
    const production = { NODE_ENV: 'production', RESEND_API_KEY: 're_test_key_not_real', EMAIL_FROM: 'SyncSpace <no-reply@syncspace.example>' };
    let saved;
    beforeEach(() => {
      saved = Object.fromEntries(Object.keys(production).map((name) => [name, process.env[name]]));
    });
    afterEach(() => { Object.assign(process.env, saved); });
    // Signed in first, in test mode; production changes only the refresh cookie and the transport.
    const inProduction = () => Object.assign(process.env, production);

    test('the email goes to the Resend API, with the card link and nothing secret', async () => {
      const t = await team();
      const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200 });
      inProduction();
      await api.comment(t.tokens.owner, 'TND-7', { text: '@Priyanka see this' }).expect(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, options] = fetch.mock.calls[0];
      expect(url).toBe('https://api.resend.com/emails');
      const sent = JSON.parse(options.body);
      expect(sent).toEqual({ from: production.EMAIL_FROM, to: ['priyanka@team3.dev'], subject: 'Tirth Test mentioned you on TND-7 on SyncSpace', text: expect.stringContaining(cardUrl(t)), html: expect.stringContaining(cardUrl(t)) });
      expectNoSecrets(sent);
      expect(outbox).toEqual([]);
    });

    test('a slow provider does not hold the response; one that refuses is logged without the address, key or body', async () => {
      const t = await team();
      let answer;
      const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
      let logged;
      const failure = new Promise((resolve) => { logged = resolve; });
      errors.mockImplementation((line) => { if (line.startsWith('Email ')) logged(line); });
      inProduction();
      // Answered while Resend has not replied yet.
      await api.editCard(t.tokens.owner, 'TND-7', { assigneeIds: [id(t.member)] }).expect(200);
      expect(fetch).toHaveBeenCalledTimes(1);
      answer({ ok: false, status: 500, json: async () => ({ message: 'mimansa@team3.dev rejected' }) });
      const line = await failure;
      expect(line).toBe('Email "Tirth Test assigned you TND-7 on SyncSpace" to m***@team3.dev failed: Resend refused the email (HTTP 500).');
      expect(line).not.toContain(production.RESEND_API_KEY);
      expect((await Card.findById(t.card._id)).assignees.map(String)).toEqual([id(t.member)]);
    });
  });
});

describe('emailNotifications on its own', () => {
  test('ignores other types, notifications without a card, board or actor, one to the actor, and a due-date one with an actor; never throws', async () => {
    const t = await team();
    await api.prefs(t.tokens.member, prefsWith()).expect(200); // due-date emails on, so only the rule stops it
    const base = { recipient: t.member._id, actor: t.owner._id, board: t.board._id, card: t.card._id, text: 'x' };
    const notes = await Notification.insertMany([
      { ...base, type: 'comment' }, { ...base, type: 'role' }, { ...base, type: 'due' },
      { ...base, type: 'assignment', card: null }, { ...base, type: 'mention', board: null },
      { ...base, type: 'assignment', recipient: t.owner._id },
    ]);
    await expect(emailNotifications(notes)).resolves.toBeUndefined();
    await expect(emailNotifications([])).resolves.toBeUndefined();
    expect(outbox).toEqual([]);
  });

  test('a card that belongs to another board than the notification says sends nothing', async () => {
    const t = await team();
    const other = await Board.create({ workspace: t.workspace._id, name: 'Other' });
    const [note] = await Notification.insertMany([{ recipient: t.member._id, actor: t.owner._id, board: other._id, card: t.card._id, type: 'assignment', text: 'assigned you' }]);
    await emailNotifications([note]);
    expect(outbox).toEqual([]);
  });

  test('names with line breaks stay on one line in the subject', async () => {
    const t = await team();
    await User.collection.updateOne({ _id: t.owner._id }, { $set: { name: 'Tirth\r\nBcc: x@evil.dev' } });
    const [note] = await Notification.insertMany([{ recipient: t.member._id, actor: t.owner._id, board: t.board._id, card: t.card._id, type: 'assignment', text: 'assigned you' }]);
    await emailNotifications([note]);
    expect(outbox[0].subject).toBe('Tirth Bcc: x@evil.dev assigned you TND-7 on SyncSpace');
    expect(outbox[0].subject).not.toMatch(/[\r\n]/);
  });
});
