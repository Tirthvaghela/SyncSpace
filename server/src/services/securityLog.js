import { logger } from '../utils/logger.js';

// Security events: failed logins, lockouts, role changes, member removals and ownership
// transfers, so an incident can be investigated (who, to whom, from where, when). Each record
// carries `security: true`, the event, account and workspace ids, and the client address (req.ip,
// as Express reads it through the trusted proxies, TRUST_PROXY). The request id is added by the
// logger. Never an email, a name, a password, a token or any other credential: the ids are enough
// to look the people up in the database when needed.
//
// Logged only once a change is committed (a change that is rolled back, refused or a repeat of an
// earlier request is not a new event).

const id = (value) => (value === null || value === undefined ? null : String(value));
const ipOf = (context) => (typeof context?.ip === 'string' && context.ip ? context.ip.slice(0, 64) : null);

function record(level, event, msg, fields) {
  logger[level](event, msg, { security: true, ...fields });
}

/** A login that failed: a wrong password for an existing account, or an unknown email. */
export function loginFailed({ accountId, context }) {
  record('warn', 'auth.login_failed', accountId ? 'Login failed: wrong password' : 'Login failed: no account for that email', {
    accountId: id(accountId),
    reason: accountId ? 'wrong_password' : 'unknown_account',
    ip: ipOf(context),
  });
}

/** Too many failed logins for one email: it is locked for `seconds`. */
export function accountLocked({ accountId, seconds, context }) {
  record('warn', 'auth.account_locked', `Login locked for ${seconds} s after repeated failures`, {
    accountId: id(accountId),
    lockedForSeconds: seconds,
    ip: ipOf(context),
  });
}

/** A login attempt refused because the email is still locked. */
export function loginRefusedLocked({ seconds, context }) {
  record('warn', 'auth.login_refused_locked', 'Login refused: still locked', { lockedForSeconds: seconds, ip: ipOf(context) });
}

/** A member's role changed (committed). */
export function memberRoleChanged({ workspaceId, actorId, targetId, from, to, context }) {
  record('info', 'members.role_changed', `Role changed from ${from} to ${to}`, {
    workspaceId: id(workspaceId),
    actorId: id(actorId),
    targetId: id(targetId),
    fromRole: from,
    toRole: to,
    ip: ipOf(context),
  });
}

/** A member was removed from a workspace, or left it (`left`). */
export function memberRemoved({ workspaceId, actorId, targetId, role, left, context }) {
  record('info', 'members.removed', left ? 'Member left the workspace' : 'Member removed from the workspace', {
    workspaceId: id(workspaceId),
    actorId: id(actorId),
    targetId: id(targetId),
    role,
    left: Boolean(left),
    ip: ipOf(context),
  });
}

/** The workspace's owner handed it to an admin (committed). */
export function ownershipTransferred({ workspaceId, actorId, targetId, context }) {
  record('info', 'workspace.owner_transferred', 'Workspace ownership transferred', {
    workspaceId: id(workspaceId),
    actorId: id(actorId),
    targetId: id(targetId),
    ip: ipOf(context),
  });
}
