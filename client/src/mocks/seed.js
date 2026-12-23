// Seed data copied from SyncSpace.html. Demo accounts only; see README for the shared demo password.
export const DEMO_PASSWORD = 'syncspace-demo';

const user = (id, initials, name, area, n) => ({
  id, initials, name, firstName: name.split(' ')[0], area, color: `var(--user-${n})`,
  email: `${name.split(' ')[0].toLowerCase()}@team3.dev`, password: DEMO_PASSWORD, verified: true,
});

const users = [
  user('tv', 'TV', 'Tirth Vaghela', 'Backend APIs and authentication', 1),
  user('pa', 'PA', 'Priyanka Awachar', 'Frontend: boards and drag-and-drop UI', 2),
  user('at', 'AT', 'Aadarsh Tripathi', 'Real-time features and live notes', 3),
  user('mp', 'MP', 'Mimansa Narendra Patle', 'Database design, search and testing', 4),
  user('mc', 'MC', 'Manish Sunil Chaudhari', 'DevOps: Docker, CI/CD, monitoring', 5),
];

const BOARD = 'sprint-4';
const list = (id, name, position, extra) => ({ id, boardId: BOARD, name, position, archived: false, ...extra });

const CHECKLISTS = {
  'TND-142': [['Store board version on the server', 1], ['Rejoin room on socket reconnect', 1], ['Skip refetch when versions match', 0], ['Replay queued mutations in order', 0]],
  'TND-138': [['KeyboardSensor with arrow keys', 1], ['Announce pick up, move and drop', 1], ['Escape restores original position', 1], ['Focus follows the moved card', 0], ['Test with NVDA and VoiceOver', 0]],
  'TND-131': [['Rotate refresh token on every use', 1], ['Detect reuse and revoke the family', 1], ['Access token kept in memory only', 1], ['Silent refresh before expiry', 1], ['Sign out all sessions endpoint', 0], ['Document cookie flags', 0]],
};
const DESCRIPTIONS = {
  'TND-142': ['When the socket drops, the client should rejoin the board room, compare the board version, and only refetch if it changed. Mutations made while offline stay in a queue and replay in order with their clientMutationId, so the sender ignores its own echo.', 'Done means: kill the socket on staging, move two cards, restore the socket, and both moves land without duplicates.'],
  'TND-138': ['Cards and lists must be movable without a mouse. Space picks up, arrows move, Space drops, Escape cancels. Every step is announced in a live region.'],
  'TND-131': ['Keep the access token in memory and the refresh token in an httpOnly, SameSite=strict cookie. Rotate on every refresh and revoke the token family if an old one is reused.'],
};

// TODO(question): the reference also shows checklist, comment and file counts on cards that
// have no such items behind them. Counts here are derived from real items instead.
// Start dates and dependencies for the Timeline, as in the Sprint 4 design reference.
const STARTS = {
  'TND-119': '2026-11-23', 'TND-121': '2026-11-23', 'TND-133': '2026-11-24', 'TND-142': '2026-11-25', 'TND-131': '2026-11-26',
  'TND-150': '2026-11-27', 'TND-138': '2026-11-30', 'TND-127': '2026-11-30', 'TND-145': '2026-12-01', 'TND-152': '2026-12-02',
  'TND-160': '2026-12-02', 'TND-147': '2026-12-03', 'TND-155': '2026-12-04',
};
const DEPENDS_ON = { 'TND-138': ['TND-119'], 'TND-145': ['TND-133'], 'TND-152': ['TND-121'], 'TND-147': ['TND-131'], 'TND-155': ['TND-145'], 'TND-150': ['TND-142'] };
const card = (id, listId, position, title, labels, priority, dueDate, assigneeIds) => ({
  id, boardId: BOARD, listId, position, title, labels, priority, dueDate, assigneeIds,
  description: (DESCRIPTIONS[id] ?? []).map((text) => `<p>${text}</p>`).join(''),
  startDate: STARTS[id] ?? null, dependencyIds: DEPENDS_ON[id] ?? [], version: 1,
  checklist: (CHECKLISTS[id] ?? []).map(([text, done], i) => ({ id: `${id}-${i}`, text, done: Boolean(done) })),
  createdAt: '2026-11-24T09:00:00', updatedAt: '2026-11-30T09:00:00',
});

const comment = (id, cardId, authorId, createdAt, text, reply = false) => ({ id, cardId, authorId, createdAt, text, reply, edited: false });
const log = (id, userId, cardId, text, createdAt) => ({ id, userId, boardId: BOARD, cardId, text, createdAt });
const notification = (id, type, actorId, cardId, text, createdAt, read, quote) => ({
  id, userId: 'mp', type, actorId, cardId, boardId: BOARD, text, createdAt, read, quote: quote ?? null,
});

export const createSeed = () => ({
  users,
  workspaces: [{ id: 'team-3', name: 'Team 3 · Weintern', slug: 'team-3', badge: 'T3', project: 'Real-Time Collaboration Platform (Project Management + Live Docs)' }],
  memberships: [['tv', 'owner'], ['pa', 'member'], ['at', 'member'], ['mp', 'member'], ['mc', 'admin']]
    .map(([userId, role]) => ({ userId, workspaceId: 'team-3', role })),
  boards: [{ id: BOARD, workspaceId: 'team-3', name: 'Sprint 4 · Real-time core', startDate: '2026-11-24', endDate: '2026-12-05', version: 1, sharedWithGuests: true }],
  lists: [
    list('backlog', 'Backlog', 1, { collapsed: true }), list('todo', 'To do', 2), list('doing', 'In progress', 3, { stage: 'progress' }),
    list('review', 'Review', 4, { stage: 'review' }), list('done', 'Done', 5, { stage: 'done' }),
  ],
  cards: [
    card('TND-161', 'backlog', 1, 'Saved filters per user', ['frontend'], 'low', '2026-12-12', ['pa']),
    card('TND-162', 'backlog', 2, 'Slack: post card moves to a chosen channel', ['integrations'], 'low', null, []),
    card('TND-163', 'backlog', 3, 'AI summary side panel behind a feature flag', ['ai'], 'medium', null, ['at']),
    card('TND-152', 'todo', 1, 'Cypress: viewer cannot edit a board', ['testing'], 'medium', '2026-12-04', ['mp']),
    card('TND-147', 'todo', 2, 'Rate-limit the invite endpoint', ['api', 'security'], 'medium', '2026-12-05', ['tv']),
    card('TND-160', 'todo', 3, 'Board filters: assignee, label, priority, due', ['frontend'], 'medium', '2026-12-04', ['pa']),
    card('TND-155', 'todo', 4, 'Alert when socket p95 latency passes 300 ms', ['devops'], 'low', '2026-12-08', ['mc']),
    card('TND-138', 'doing', 1, 'Keyboard drag with screen-reader announcements', ['frontend', 'a11y'], 'urgent', '2026-12-02', ['pa']),
    card('TND-142', 'doing', 2, 'Reconnect: rejoin room, refetch board, replay queue', ['realtime'], 'high', '2026-11-28', ['at', 'tv']),
    card('TND-131', 'doing', 3, 'Refresh-token rotation with httpOnly cookie', ['api', 'security'], 'high', '2026-12-03', ['tv']),
    card('TND-127', 'doing', 4, 'Text index for cards, notes and comments', ['database', 'search'], 'medium', '2026-12-04', ['mp']),
    card('TND-150', 'review', 1, 'Named cursors and selections in notes', ['realtime'], 'high', '2026-12-02', ['at']),
    card('TND-145', 'review', 2, 'Staging deploy job with smoke tests', ['devops'], 'medium', '2026-12-03', ['mc']),
    card('TND-119', 'done', 1, 'Fractional positions for card ordering', ['database'], 'medium', '2026-11-26', ['mp', 'pa']),
    card('TND-121', 'done', 2, 'Membership roles and the can() helper', ['api'], 'high', '2026-11-27', ['tv']),
    card('TND-133', 'done', 3, 'Docker Compose for local Mongo and Redis', ['devops'], 'low', '2026-11-25', ['mc']),
  ],
  comments: [
    comment('c1', 'TND-142', 'tv', '2026-11-29T10:12:00', 'Server side is ready. board:join now returns the board version, so the client can skip the refetch when nothing changed.'),
    comment('c2', 'TND-142', 'at', '2026-11-29T10:40:00', '@Tirth nice. I will compare versions on rejoin and only refetch on a mismatch.', true),
    comment('c3', 'TND-142', 'mc', '2026-11-30T16:05:00', 'Staging has a socket drop switch now if you want to test this: set CHAOS_SOCKET=1 on the api service.'),
    comment('c4', 'TND-138', 'mp', '2026-11-30T11:20:00', '@Priyanka the drop announcement should include the position, e.g. "position 2 of 4 in Review". I added it to the Cypress spec.'),
  ],
  activity: [
    log('a1', 'at', 'TND-142', 'moved TND-142 from To do to In progress', '2026-11-27T11:00:00'),
    log('a2', 'tv', 'TND-142', 'checked "Store board version on the server"', '2026-11-29T10:10:00'),
    log('a3', 'mp', 'TND-142', 'changed due date Nov 26 → Nov 28', '2026-11-30T09:20:00'),
  ].reverse(),
  notifications: [
    notification('n1', 'mention', 'tv', 'TND-131', 'mentioned you in', '2026-12-01T10:42:00', false, '@Mimansa can you add a Cypress case for token reuse? The family should be revoked.'),
    notification('n2', 'assignment', 'pa', 'TND-152', 'assigned you', '2026-12-01T09:58:00', false),
    notification('n3', 'due', null, 'TND-127', 'is due in 3 days', '2026-12-01T08:00:00', false),
    notification('n4', 'comment', 'at', 'TND-142', 'replied in', '2026-11-30T17:00:00', true),
  ],
  preferences: {},
  invites: [{ id: 'inv-demo', token: 'demo-invite', createdAt: '2026-11-30T09:00:00.000Z', workspaceId: 'team-3', inviterId: 'tv', email: 'qa.intern@weintern.example', role: 'member', status: 'pending', expiresAt: '2026-12-07' }],
  loginFailures: {},
  mutations: {},
  nextCardNumber: 164,
  // Monitoring examples (Phase 5): due-date reminders in the states the reminder job leaves them
  // (sent, in progress, given up after every attempt, skipped, expired). No attachments are seeded:
  // the attachment specs expect none at first; tests/e2e/monitoring.cy.js adds its own.
  reminders: [
    ...[['TND-127', 'mp'], ['TND-145', 'mc'], ['TND-138', 'pa']].map(([cardId, recipientId], i) => ({ id: `rem-${i + 1}`, boardId: BOARD, cardId, recipientId, remindOn: '2026-12-01', status: 'sent', attempts: 1 })),
    { id: 'rem-4', boardId: BOARD, cardId: 'TND-147', recipientId: 'tv', remindOn: '2026-12-01', status: 'pending', attempts: 0 },
    { id: 'rem-5', boardId: BOARD, cardId: 'TND-155', recipientId: 'mc', remindOn: '2026-12-01', status: 'pending', attempts: 5 },
    { id: 'rem-6', boardId: BOARD, cardId: 'TND-152', recipientId: 'mp', remindOn: '2026-12-01', status: 'skipped', reason: 'preference', attempts: 1 },
    { id: 'rem-7', boardId: BOARD, cardId: 'TND-131', recipientId: 'tv', remindOn: '2026-11-30', status: 'sent', attempts: 1 },
    { id: 'rem-8', boardId: BOARD, cardId: 'TND-150', recipientId: 'at', remindOn: '2026-11-30', status: 'sent', attempts: 1 },
    { id: 'rem-9', boardId: BOARD, cardId: 'TND-142', recipientId: 'at', remindOn: '2026-11-28', status: 'expired', reason: 'day-passed', attempts: 2 },
  ],
});
