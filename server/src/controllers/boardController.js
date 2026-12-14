import { cardActivity, createBoard, getBoard, listActivity, listBoards, myCards, readToday } from '../services/boardService.js';
import { applyBoardTemplate } from '../services/cardService.js';
import { createList, updateList } from '../services/listService.js';
import { readNewBoard, readTemplateChoice } from '../validators/board.js';
import { readMyCardsQuery } from '../validators/card.js';
import { readListChanges, readNewList } from '../validators/list.js';

export async function getBoards(req, res) {
  res.json({ success: true, message: 'OK', data: await listBoards(req.user, { today: readToday(req.query.today) }) });
}

export async function getOneBoard(req, res) {
  res.json({ success: true, message: 'OK', data: await getBoard(req.user, req.params.id) });
}

// 201 with the new board; 200 with the same board when the request repeats one that was just
// made. The workspace comes from the session, never from the body.
export async function postBoard(req, res) {
  const { board, created } = await createBoard(req.user, readNewBoard(req.body));
  res.status(created ? 201 : 200).json({ success: true, message: created ? 'Board created' : 'OK', data: board });
}

export async function getMyCards(req, res) {
  res.json({ success: true, message: 'OK', data: await myCards(req.user, readMyCardsQuery(req.query)) });
}

export async function getActivity(req, res) {
  res.json({ success: true, message: 'OK', data: await listActivity(req.user) });
}

export async function postBoardTemplate(req, res) {
  res.json({ success: true, message: 'OK', data: await applyBoardTemplate(req.user, req.params.id, readTemplateChoice(req.body)) });
}

export async function getCardActivity(req, res) {
  res.json({ success: true, message: 'OK', data: await cardActivity(req.user, req.params.id) });
}

// 200 with { list, version }, as the mock answers. A repeat of an earlier request (the same
// clientMutationId and body) gets that request's original answer.
export async function postList(req, res) {
  const { status, body } = await createList(req.user, req.params.id, readNewList(req.body));
  res.status(status).json({ success: true, message: 'OK', data: body });
}

// PATCH /api/lists/:id: 200 with { list, version }, as the mock answers; a repeat gets the
// original answer.
export async function patchList(req, res) {
  const { status, body } = await updateList(req.user, req.params.id, readListChanges(req.body));
  res.status(status).json({ success: true, message: 'OK', data: body });
}
