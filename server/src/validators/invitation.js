import { EMAIL_PATTERN, INVITABLE_ROLES } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';
import { readDelete } from './card.js';

export const MAX_INVITES = 20;

const fail = (message) => { throw new HttpError(400, message); };
const shown = (value) => (value.length > 60 ? `${value.slice(0, 57)}...` : value);

/**
 * The body of POST /api/workspace/invites, `{ invites: [{ email, role }] }`, checked and
 * normalized: addresses trimmed and lowercased, repeats of the same address and role merged.
 * The whole request is refused if any entry is invalid, so nothing is sent by halves.
 */
export function readInvites(body) {
  const list = body?.invites;
  if (list === undefined || list === null) fail('Add at least one email address.');
  if (!Array.isArray(list)) fail('Check the form and try again.');
  if (!list.length) fail('Add at least one email address.');
  if (list.length > MAX_INVITES) fail(`Invite up to ${MAX_INVITES} people at a time.`);

  const roles = new Map();
  for (const item of list) {
    if (typeof item?.email !== 'string' || typeof item.role !== 'string') fail('Check the form and try again.');
    const email = item.email.trim().toLowerCase();
    if (email.length > 254 || !EMAIL_PATTERN.test(email)) fail(`Check this email address: ${shown(item.email.trim())}`);
    if (item.role === 'owner') fail("An invitation can't make someone an Owner. Choose Admin, Member or Viewer.");
    if (!INVITABLE_ROLES.includes(item.role)) fail('Choose Admin, Member or Viewer for each person.');
    if (roles.has(email) && roles.get(email) !== item.role) fail(`${shown(email)} is listed twice with different roles.`);
    roles.set(email, item.role);
  }
  return [...roles].map(([email, role]) => ({ email, role }));
}

/** The body of a resend or revoke: `{ clientMutationId }` and nothing else, read like a card delete. */
export const readInvitationChange = readDelete;
