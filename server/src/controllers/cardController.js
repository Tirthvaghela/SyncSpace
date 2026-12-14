import { createCard, deleteCard, moveCard, updateCard } from '../services/cardService.js';
import { readCardChanges, readDelete, readMove, readNewCard } from '../validators/card.js';

// A repeat of an earlier request (the same clientMutationId and body) gets that request's
// original status and data.
const send = (res, { status, body }) => res.status(status).json({ success: true, message: 'OK', data: body });

export async function postCard(req, res) {
  send(res, await createCard(req.user, req.params.id, readNewCard(req.body)));
}

export async function patchCard(req, res) {
  send(res, await updateCard(req.user, req.params.id, readCardChanges(req.body)));
}

export async function patchCardMove(req, res) {
  send(res, await moveCard(req.user, req.params.id, readMove(req.body)));
}

export async function deleteCardRoute(req, res) {
  send(res, await deleteCard(req.user, req.params.id, readDelete(req.body)));
}
