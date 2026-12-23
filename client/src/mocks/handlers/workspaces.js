import { badgeFor } from '../../lib/badge.js';
import { todayISO } from '../../lib/dates.js';
import { useMockControl } from '../control.js';
import { uuid } from '../../lib/ids.js';
import { authorize, clean, defaultPreferences, fail, membershipOf, notify, publicUser, roleOf, sharedWith } from './shared.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const myWorkspace = (ctx) => membershipOf(ctx.db, ctx.user.id)?.workspaceId ?? fail(403, 'Join a workspace first.');

// Changing roles and removing members, as the server does (server/src/services/memberService.js).
const ROLE_LABELS = { admin: 'Admin', member: 'Member', viewer: 'Viewer' };
const NO_PERMISSION = "You don't have permission to do that.";
function checkAuthority(actorRole, target, to) {
  if (target.role === 'owner') fail(403, "The workspace owner can't be changed or removed.");
  if (actorRole === 'owner') return;
  if (actorRole !== 'admin') fail(403, NO_PERMISSION);
  if (target.role === 'admin' || to === 'admin') fail(403, 'Only the owner can make someone an admin, or change or remove an admin.');
}
const memberOf = (ctx, workspaceId) => ctx.db.memberships.find((m) => m.userId === ctx.params[0] && m.workspaceId === workspaceId)
  ?? fail(404, 'This person is not a member of this workspace.');
const inSevenDays = (ctx) => new Date(new Date(ctx.now).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
const invitationView = ({ id, email, role, status, expiresAt, createdAt, inviterId }) => ({ id, email, role, status, expiresAt, invitedAt: createdAt ?? null, inviterId });
function invitationManager(ctx) {
  const workspaceId = myWorkspace(ctx);
  if (!['owner', 'admin'].includes(roleOf(ctx))) fail(403, 'Only owners and admins can manage invitations.');
  return workspaceId;
}
function pendingInvitation(ctx, workspaceId) {
  const invite = ctx.db.invites.find((i) => i.id === ctx.params[0] && i.workspaceId === workspaceId) ?? fail(404, 'This invitation does not exist.');
  if (invite.status !== 'pending') fail(409, 'This invitation is no longer pending.');
  // As the server: admin invitations are the owner's to send again or revoke.
  if (invite.role === 'admin' && roleOf(ctx) !== 'owner') fail(403, 'Only the owner can send again or revoke an admin invitation.');
  return invite;
}
// Monitoring (Phase 5), as server/src/services/monitoringService.js answers: the same shape, roles
// and rules, counted from the mock's records. The mock has no sockets: "connected now" is this tab
// and, while the simulator runs, its simulated teammates (src/mocks/simulator.js, PRESENCE).
const SIMULATED_ONLINE = ['at', 'tv', 'pa', 'mc'];
const OVERDUE_MS = 5 * 60_000;
const MAX_REMINDER_ATTEMPTS = 5;
const ROLE_KEYS = ['owner', 'admin', 'member', 'viewer'];
const reminderCounts = () => ({ total: 0, sent: 0, inProgress: 0, failed: 0, skipped: 0, expired: 0 });
function monitoringOf(ctx, workspaceId) {
  const nowMs = Date.parse(ctx.now);
  const memberships = ctx.db.memberships.filter((m) => m.workspaceId === workspaceId);
  const byRole = Object.fromEntries(ROLE_KEYS.map((role) => [role, memberships.filter((m) => m.role === role).length]));
  const memberIds = new Set(memberships.map((m) => m.userId));
  const online = new Set([ctx.user.id, ...(useMockControl.getState().auto ? SIMULATED_ONLINE : [])].filter((id) => memberIds.has(id)));
  const boards = new Set(ctx.db.boards.filter((b) => b.workspaceId === workspaceId).map((b) => b.id));
  const files = (ctx.db.attachments ?? []).filter((a) => boards.has(a.boardId));
  const due = (a) => (a.cleanupAt ? Date.parse(a.cleanupAt) : Date.parse(a.createdAt) + 70 * 60_000);
  const of = (status) => files.filter((a) => a.status === status);
  const ready = of('ready');
  const pending = of('pending');
  const deleting = of('deleting');
  const expired = pending.filter((a) => due(a) <= nowMs);
  const problems = deleting.filter((a) => (a.deleteAttempts ?? 0) > 0 || due(a) <= nowMs - OVERDUE_MS)
    .sort((a, b) => (b.deleteAttempts ?? 0) - (a.deleteAttempts ?? 0) || due(a) - due(b)).slice(0, 10);
  const today = todayISO();
  const dueToday = reminderCounts();
  const retained = reminderCounts();
  for (const r of (ctx.db.reminders ?? []).filter((x) => boards.has(x.boardId))) {
    const failed = ['pending', 'notified'].includes(r.status) && (r.attempts ?? 0) >= MAX_REMINDER_ATTEMPTS;
    const key = failed ? 'failed' : { pending: 'inProgress', notified: 'inProgress', sent: 'sent', skipped: 'skipped', expired: 'expired' }[r.status];
    if (!key) continue;
    for (const bucket of r.remindOn === today ? [dueToday, retained] : [retained]) { bucket[key] += 1; bucket.total += 1; }
  }
  return {
    generatedAt: new Date().toISOString(),
    // Mock mode runs no server, so no Redis: "not configured" unless a test sets another state.
    service: { api: 'ready', liveUpdates: 'available', redis: useMockControl.getState().redis ?? { configured: false, status: 'not-configured', error: null } },
    people: { members: memberships.length, byRole, connected: { status: 'available', people: online.size, tabs: online.size } },
    attachments: {
      files: ready.length,
      bytes: ready.reduce((sum, a) => sum + a.size, 0),
      uploading: pending.length - expired.length,
      expiredUploads: expired.length,
      expiredUploadsOverdue: expired.filter((a) => due(a) <= nowMs - OVERDUE_MS).length,
      deletions: {
        pending: deleting.length,
        retrying: deleting.filter((a) => (a.deleteAttempts ?? 0) > 0).length,
        overdue: deleting.filter((a) => due(a) <= nowMs - OVERDUE_MS).length,
      },
      problems: problems.map((a) => ({ fileName: a.fileName, attempts: a.deleteAttempts ?? 0, lastError: a.lastError ?? null, nextAttemptAt: a.cleanupAt ? new Date(Date.parse(a.cleanupAt)).toISOString() : null })),
    },
    reminders: { status: 'available', today, createdForToday: true, dueToday, retainedDays: 35, retained },
    errors: { status: 'unavailable', reason: 'Server logs are written to the hosting platform and are not stored or linked to a workspace, so recent errors cannot be shown here.' },
  };
}
const workspaceMembers = (db, workspaceId) => db.memberships.filter((m) => m.workspaceId === workspaceId).map((m) => m.userId);

export default [
  ['GET', '/workspace', (ctx) => {
    const { db, user } = ctx;
    const membership = membershipOf(db, user.id);
    if (!membership) return null;
    return {
      workspace: db.workspaces.find((w) => w.id === membership.workspaceId),
      role: roleOf(ctx),
      members: db.memberships.filter((m) => m.workspaceId === membership.workspaceId)
        .map((m) => ({ ...publicUser(db.users.find((u) => u.id === m.userId)), role: m.role })),
    };
  }],
  ['POST', '/workspaces', ({ db, user, body }) => {
    const name = clean(body.name);
    const slug = clean(body.slug);
    if (!name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) fail(400, 'Check the workspace name and URL.');
    if (membershipOf(db, user.id)) fail(409, 'You already belong to a workspace.');
    if (db.workspaces.some((w) => w.slug === slug)) fail(409, 'That URL is taken. Try another one.');
    const badge = name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
    const workspace = { id: uuid(), name, slug, badge };
    db.workspaces.push(workspace);
    db.memberships.push({ userId: user.id, workspaceId: workspace.id, role: 'owner' });
    return workspace;
  }],
  // ---------- Settings (Phase 4), as server/src/services/workspaceSettingsService.js ----------
  ['PATCH', '/workspace', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    if (!['owner', 'admin'].includes(roleOf(ctx))) fail(403, NO_PERMISSION);
    const body = ctx.body ?? {};
    if (Object.keys(body).some((k) => !['name', 'currentName'].includes(k)) || typeof body.currentName !== 'string') fail(400, 'Check the form and try again.');
    if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') fail(400, 'Check the form and try again.');
    const name = String(body.name ?? '').trim().replace(/s+/g, ' ');
    if (!name) fail(400, 'Name your workspace.');
    if (name.length > 60) fail(400, 'Use up to 60 characters for the workspace name.');
    if (/[\u0000-\u001f\u007f]/.test(name)) fail(400, 'Use letters, numbers and punctuation in the workspace name.');
    const workspace = ctx.db.workspaces.find((w) => w.id === workspaceId);
    const view = () => ({ id: workspace.id, name: workspace.name, slug: workspace.slug, badge: workspace.badge });
    if (workspace.name === name) return view();
    if (workspace.name !== body.currentName) fail(409, `Someone renamed the workspace to "${workspace.name}" meanwhile. Check the name and try again.`);
    workspace.name = name;
    workspace.badge = badgeFor(name, workspace.slug);
    ctx.emit('workspace:updated', { workspaceId, actorId: ctx.user.id, workspace: view() }, workspaceMembers(ctx.db, workspaceId));
    return view();
  }],
  ['POST', '/workspace/owner', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    const body = ctx.body ?? {};
    if (Object.keys(body).some((k) => !['userId', 'clientMutationId'].includes(k))) fail(400, 'Check the form and try again.');
    if (typeof body.clientMutationId !== 'string' || !body.clientMutationId) fail(400, 'Every change needs a valid clientMutationId.');
    if (typeof body.userId !== 'string' || !body.userId) fail(400, 'Choose an admin to make the owner.');
    if (roleOf(ctx) !== 'owner') fail(403, 'Only the workspace owner can transfer ownership.');
    if (body.userId === ctx.user.id) fail(400, 'You already own this workspace.');
    const target = ctx.db.memberships.find((m) => m.userId === body.userId && m.workspaceId === workspaceId) ?? fail(404, 'This person is not a member of this workspace.');
    if (target.role !== 'admin') fail(409, 'Ownership can only go to an admin. Make them an admin first.');
    const mine = ctx.db.memberships.find((m) => m.userId === ctx.user.id && m.workspaceId === workspaceId);
    const workspace = ctx.db.workspaces.find((w) => w.id === workspaceId);
    mine.role = 'admin';
    target.role = 'owner';
    if ('owner' in workspace) workspace.owner = target.userId;
    const view = (m) => ({ ...publicUser(ctx.db.users.find((u) => u.id === m.userId)), role: m.role });
    const result = { owner: view(target), previousOwner: view(mine) };
    notify(ctx, target.userId, { type: 'role', text: `made you the owner of ${workspace.name}` });
    const to = workspaceMembers(ctx.db, workspaceId);
    for (const member of [result.owner, result.previousOwner]) ctx.emit('workspace:member-updated', { workspaceId, actorId: ctx.user.id, clientMutationId: body.clientMutationId, member }, to);
    return result;
  }],
  ['GET', '/workspace/monitoring', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    if (!['owner', 'admin'].includes(roleOf(ctx))) fail(403, NO_PERMISSION);
    if (Object.keys(ctx.query ?? {}).length) fail(400, 'This page takes no parameters.');
    return monitoringOf(ctx, workspaceId);
  }],
  // As the server answers (server/src/services/invitationService.js): one result per address,
  // "invited", "already_invited" (no second email) or "already_member"; 409 when all are members.
  ['POST', '/workspace/invites', (ctx) => {
    authorize(ctx, 'workspace:invite');
    const workspaceId = myWorkspace(ctx);
    for (const { email, role } of ctx.body.invites) {
      if (!EMAIL.test(email) || !['admin', 'member', 'viewer'].includes(role)) fail(400, 'Check the email addresses.');
    }
    // As the server: only the owner invites admins; the whole request is refused.
    if (roleOf(ctx) !== 'owner' && ctx.body.invites.some(({ role }) => role === 'admin')) fail(403, 'Only the owner can invite someone as an admin.');
    const invitations = ctx.body.invites.map(({ email: typed, role }) => {
      const email = typed.trim().toLowerCase();
      const member = ctx.db.memberships.find((m) => m.workspaceId === workspaceId && ctx.db.users.find((u) => u.id === m.userId)?.email === email);
      if (member) return { email, role: member.role, status: 'already_member' };
      const pending = ctx.db.invites.find((i) => i.workspaceId === workspaceId && i.email === email && i.status === 'pending');
      if (pending) return { email, role: pending.role, status: 'already_invited', expiresAt: pending.expiresAt };
      const invite = { id: uuid(), token: uuid(), createdAt: ctx.now, workspaceId, inviterId: ctx.user.id, email, role, status: 'pending', expiresAt: inSevenDays(ctx) };
      ctx.db.invites.push(invite);
      return { email, role, status: 'invited', expiresAt: invite.expiresAt };
    });
    if (invitations.every((i) => i.status === 'already_member')) {
      fail(409, invitations.length === 1 ? 'That person is already a member of this workspace.' : 'Everyone on the list is already a member of this workspace.');
    }
    return { sent: invitations.filter((i) => i.status === 'invited').length, invitations };
  }],
  // Pending invitations, resending and revoking, as the server does.
  ['GET', '/workspace/invitations', (ctx) => {
    const workspaceId = invitationManager(ctx);
    const invitations = ctx.db.invites.filter((i) => i.workspaceId === workspaceId && i.status === 'pending')
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))).map(invitationView);
    return { invitations };
  }],
  ['POST', '/workspace/invitations/:id/resend', (ctx) => {
    const invite = pendingInvitation(ctx, invitationManager(ctx));
    invite.token = uuid(); // the old link stops working
    invite.expiresAt = inSevenDays(ctx);
    return { invitation: invitationView(invite) };
  }],
  ['DELETE', '/workspace/invitations/:id', (ctx) => {
    const invite = pendingInvitation(ctx, invitationManager(ctx));
    invite.status = 'revoked';
    return { invitation: invitationView(invite) };
  }],
  ['PATCH', '/workspace/members/:id', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    const actorRole = roleOf(ctx);
    if (!['owner', 'admin'].includes(actorRole)) fail(403, NO_PERMISSION);
    if (!Object.hasOwn(ROLE_LABELS, ctx.body?.role)) fail(400, 'Choose admin, member or viewer.');
    const target = memberOf(ctx, workspaceId);
    if (target.userId === ctx.user.id) fail(403, "You can't change your own role.");
    checkAuthority(actorRole, target, ctx.body.role);
    const changed = target.role !== ctx.body.role;
    target.role = ctx.body.role;
    const member = { ...publicUser(ctx.db.users.find((u) => u.id === target.userId)), role: target.role };
    if (changed) {
      notify(ctx, target.userId, { type: 'role', text: `changed your role to ${ROLE_LABELS[target.role]}` });
      ctx.emit('workspace:member-updated', { workspaceId, actorId: ctx.user.id, clientMutationId: ctx.body.clientMutationId, member }, workspaceMembers(ctx.db, workspaceId));
    }
    return { member };
  }],
  ['DELETE', '/workspace/members/:id', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    const self = ctx.params[0] === ctx.user.id;
    const actorRole = roleOf(ctx);
    if (!self && !['owner', 'admin'].includes(actorRole)) fail(403, NO_PERMISSION);
    const target = memberOf(ctx, workspaceId);
    if (target.role === 'owner') fail(403, self ? "The workspace owner can't leave the workspace." : "The workspace owner can't be changed or removed.");
    if (!self) checkAuthority(actorRole, target);
    const recipients = workspaceMembers(ctx.db, workspaceId);
    ctx.db.memberships = ctx.db.memberships.filter((m) => m !== target);
    ctx.db.boards.filter((b) => b.workspaceId === workspaceId).forEach((b) => { b.viewerIds = (b.viewerIds ?? []).filter((id) => id !== target.userId); });
    if (!self) notify(ctx, target.userId, { type: 'role', text: `removed you from ${ctx.db.workspaces.find((w) => w.id === workspaceId).name}` });
    ctx.emit('workspace:member-removed', { workspaceId, actorId: ctx.user.id, clientMutationId: ctx.body?.clientMutationId, userId: target.userId }, recipients);
    return null;
  }],
  ['GET', '/activity', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    const ids = ctx.db.boards.filter((b) => b.workspaceId === workspaceId && (roleOf(ctx) !== 'viewer' || sharedWith(b, ctx.user.id))).map((b) => b.id);
    return ctx.db.activity.filter((a) => ids.includes(a.boardId)).slice(0, 12);
  }],
  ['POST', '/access-requests', (ctx) => {
    const workspaceId = myWorkspace(ctx);
    const page = clean(ctx.body.page).slice(0, 40);
    ctx.db.memberships.filter((m) => m.workspaceId === workspaceId && m.role === 'owner')
      .forEach((m) => notify(ctx, m.userId, { type: 'role', text: `asked for access to ${page}` }));
    return null;
  }],
  ['GET', '/notifications', ({ db, user }) => db.notifications.filter((n) => n.userId === user.id)],
  ['PATCH', '/notifications/:id', ({ db, user, params, body }) => {
    const item = db.notifications.find((n) => n.id === params[0] && n.userId === user.id) ?? fail(404, 'Notification not found.');
    item.read = Boolean(body.read);
    return item;
  }],
  ['POST', '/notifications/read-all', ({ db, user }) => {
    db.notifications.forEach((n) => { if (n.userId === user.id) n.read = true; });
    return null;
  }],
  ['GET', '/notifications/preferences', ({ db, user }) => db.preferences[user.id] ?? defaultPreferences()],
  ['PUT', '/notifications/preferences', ({ db, user, body }) => {
    const saved = defaultPreferences();
    for (const type of Object.keys(saved)) {
      for (const channel of ['inApp', 'email']) saved[type][channel] = Boolean(body?.[type]?.[channel]);
    }
    db.preferences[user.id] = saved;
    return saved;
  }],
];
