import { SLUG_PATTERN } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';
import { readMutationId } from './card.js';

// The same limits as the onboarding form (client/src/features/onboarding/OnboardingPage.jsx)
// and the Workspace model.
export const MAX_NAME_LENGTH = 60;
export const MAX_SLUG_LENGTH = 40;

const fail = (message) => { throw new HttpError(400, message); };
// A missing field gets its own message; another type (such as an object sent to try a
// database operator) gets a general one.
const text = (value, missing) => {
  if (value === undefined || value === null) fail(missing);
  return typeof value === 'string' ? value : fail('Check the form and try again.');
};

/** The workspace name, as onboarding and Settings take it. */
export function readWorkspaceName(value) {
  const name = text(value, 'Name your workspace.').trim().replace(/\s+/g, ' ');
  if (!name) fail('Name your workspace.');
  if (name.length > MAX_NAME_LENGTH) fail(`Use up to ${MAX_NAME_LENGTH} characters for the workspace name.`);
  if (/[\u0000-\u001f\u007f]/.test(name)) fail('Use letters, numbers and punctuation in the workspace name.');
  return name;
}

/** The body of POST /api/workspaces, `{ name, slug }`, checked and normalized. Other fields are ignored. */
export function readNewWorkspace(body) {
  const name = readWorkspaceName(body?.name);

  const slug = text(body?.slug, 'Choose a workspace URL.').trim().toLowerCase();
  if (slug.length > MAX_SLUG_LENGTH) fail(`Use up to ${MAX_SLUG_LENGTH} characters for the workspace URL.`);
  if (!SLUG_PATTERN.test(slug)) fail('Use lowercase letters, numbers and single hyphens for the workspace URL.');
  return { name, slug };
}

const only = (body, fields) => {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !fields.includes(key))) fail('Check the form and try again.');
};

/**
 * PATCH /api/workspace (Settings): `{ name, currentName }`. `currentName` is the name the person
 * was editing from, so a rename made by someone else meanwhile is not silently replaced. The badge
 * is always derived from the name; the URL (slug) never changes.
 */
export function readWorkspaceUpdate(body) {
  only(body, ['name', 'currentName']);
  if (typeof body.currentName !== 'string' || body.currentName.length > 200) fail('Check the form and try again.');
  return { name: readWorkspaceName(body.name), currentName: body.currentName };
}

/** POST /api/workspace/owner: `{ userId, clientMutationId }`; the rest of the body is the payload a repeat must match. */
export function readOwnerTransfer(body) {
  only(body, ['userId', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  if (typeof body.userId !== 'string' || !/^[a-f0-9]{24}$/.test(body.userId)) fail('Choose an admin to make the owner.');
  return { userId: body.userId, clientMutationId, payload: { userId: body.userId } };
}
