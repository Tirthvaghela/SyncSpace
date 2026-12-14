import { createBoardView, deleteBoardView, listBoardViews, updateBoardView } from '../services/boardViewService.js';
import { readBoardViewChanges, readNewBoardView } from '../validators/boardView.js';

const ok = (res, data, status = 200) => res.status(status).json({ success: true, message: 'OK', data });

// GET /api/boards/:id/views
export async function getBoardViews(req, res) {
  ok(res, await listBoardViews(req.user, req.params.id));
}

// POST /api/boards/:id/views: 201 with the view, or 200 for a repeat of the same request.
export async function postBoardView(req, res) {
  const { status, body } = await createBoardView(req.user, req.params.id, readNewBoardView(req.body));
  ok(res, body, status);
}

// PATCH /api/boards/:id/views/:viewId
export async function patchBoardView(req, res) {
  ok(res, await updateBoardView(req.user, req.params.id, req.params.viewId, readBoardViewChanges(req.body)));
}

// DELETE /api/boards/:id/views/:viewId
export async function deleteBoardViewRoute(req, res) {
  ok(res, await deleteBoardView(req.user, req.params.id, req.params.viewId));
}
