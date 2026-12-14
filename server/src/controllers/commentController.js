import { createComment, deleteComment, listComments, reactToComment, updateComment } from '../services/commentService.js';
import { readCommentDelete, readCommentEdit, readNewComment, readReaction } from '../validators/comment.js';

// Every answer is 200, as the mock answers; a repeat of an earlier write (the same
// clientMutationId and body) gets that request's original status and data.
const send = (res, { status, body }) => res.status(status).json({ success: true, message: 'OK', data: body });

// GET /api/cards/:id/comments
export async function getComments(req, res) {
  res.json({ success: true, message: 'OK', data: await listComments(req.user, req.params.id) });
}

// POST /api/cards/:id/comments: { comment, mentioned, version }
export async function postComment(req, res) {
  send(res, await createComment(req.user, req.params.id, readNewComment(req.body)));
}

// PATCH /api/comments/:id: { comment, mentioned, version }
export async function patchComment(req, res) {
  send(res, await updateComment(req.user, req.params.id, readCommentEdit(req.body)));
}

// PUT /api/comments/:id/reactions: { comment, version }
export async function putReaction(req, res) {
  send(res, await reactToComment(req.user, req.params.id, readReaction(req.body)));
}

// DELETE /api/comments/:id: { version }
export async function deleteCommentRoute(req, res) {
  send(res, await deleteComment(req.user, req.params.id, readCommentDelete(req.body)));
}
