import { INVITABLE_ROLES } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';
import { onlyFields, readDelete, readMutationId } from './card.js';

// Bodies of the member routes (PATCH and DELETE /api/workspace/members/:userId). No frontend
// sends them yet; they follow the other writes: unknown fields are refused and every change
// carries a clientMutationId, so a repeat gets the first answer.

// The roles a member can be given: the same three an invitation can carry. "owner" is never
// given: the workspace's owner is fixed.
export const ASSIGNABLE_ROLES = INVITABLE_ROLES;
export const ROLE_MESSAGE = 'Choose admin, member or viewer.';

/** `{ role, clientMutationId }`. */
export function readRoleChange(body) {
  onlyFields(body, ['role', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  if (!ASSIGNABLE_ROLES.includes(body.role)) throw new HttpError(400, ROLE_MESSAGE);
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, role: body.role };
}

/** `{ clientMutationId }`, read like a card delete. */
export const readMemberRemoval = readDelete;
