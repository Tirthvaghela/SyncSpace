import { randomUUID } from 'node:crypto';
import { CLIENT_ID_PATTERN, REACTIONS } from '../models/constants.js';
import { HttpError } from '../utils/httpError.js';
import { onlyFields, readDelete, readMutationId } from './card.js';

// The request shapes come from the frontend (client/src/stores/boardStore.js, addComment,
// editComment and deleteComment) and the rules from its mock (client/src/mocks/handlers/boards.js,
// the /comments routes), tightened as the card and list validators are: unknown fields are
// refused and the text must be a string. Line breaks are kept: a comment may span lines.

export const MAX_COMMENT_LENGTH = 4000;
// The mock's message for every unusable text.
export const COMMENT_TEXT_MESSAGE = `Write a comment of up to ${MAX_COMMENT_LENGTH} characters.`;

const fail = (message) => { throw new HttpError(400, message); };

/** Trimmed, 1 to 4000 characters, as the mock's clean() and length check. */
export function readCommentText(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_COMMENT_LENGTH) fail(COMMENT_TEXT_MESSAGE);
  return text;
}

/**
 * The body of POST /api/cards/:id/comments, `{ id?, text, reply?, clientMutationId }`. Resolves
 * with the mutation id, the payload to fingerprint (the body without the mutation id, as the mock
 * does) and the normalized input. Without an `id`, one is made the way the frontend makes them
 * ("c_<uuid>"), as the mock makes one; a repeat of the same request gets the comment made the
 * first time. `reply` is read as the mock reads it, `Boolean(reply)`.
 */
export function readNewComment(body) {
  onlyFields(body, ['id', 'text', 'reply', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  const text = readCommentText(body.text);
  let id = body.id ?? null;
  if (id !== null && (typeof id !== 'string' || !CLIENT_ID_PATTERN.test(id))) fail('That comment id is not valid.');
  id ??= `c_${randomUUID()}`;
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, input: { id, text, reply: Boolean(body.reply) } };
}

/** The body of PATCH /api/comments/:id, `{ text, clientMutationId }`. */
export function readCommentEdit(body) {
  onlyFields(body, ['text', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  const text = readCommentText(body.text);
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, text };
}

/**
 * The body of PUT /api/comments/:id/reactions, `{ emoji, on, clientMutationId }`: adds (`on: true`)
 * or removes the signed-in person's reaction. Setting a state rather than toggling it, so a
 * repeated request never undoes itself.
 */
export function readReaction(body) {
  onlyFields(body, ['emoji', 'on', 'clientMutationId']);
  const clientMutationId = readMutationId(body.clientMutationId);
  if (!REACTIONS.includes(body.emoji)) fail('Choose one of the reactions offered.');
  if (typeof body.on !== 'boolean') fail('Say whether to add or remove the reaction.');
  const { clientMutationId: omitted, ...payload } = body;
  return { clientMutationId, payload, emoji: body.emoji, on: body.on };
}

/** The body of DELETE /api/comments/:id, `{ clientMutationId }`, read like a card delete. */
export const readCommentDelete = readDelete;
