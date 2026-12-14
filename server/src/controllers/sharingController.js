import { listBoardViewers, shareBoard, unshareBoard } from '../services/sharingService.js';
import { readDelete } from '../validators/card.js';

// Board sharing with Viewers (see sharingService.js). Both writes take `{ clientMutationId }`
// only, read like a card delete; a repeat gets the first answer.

export async function getBoardViewers(req, res) {
  res.json({ success: true, message: 'OK', data: await listBoardViewers(req.user, req.params.id) });
}

export async function putBoardViewer(req, res) {
  const { status, body } = await shareBoard(req.user, req.params.id, req.params.userId, readDelete(req.body));
  res.status(status).json({ success: true, message: 'OK', data: body });
}

export async function deleteBoardViewer(req, res) {
  const { status, body } = await unshareBoard(req.user, req.params.id, req.params.userId, readDelete(req.body));
  res.status(status).json({ success: true, message: 'OK', data: body });
}
