import { todayISO } from '../../lib/dates.js';
import { request } from './http.js';

export const boardsApi = {
  // counts.overdue is counted against the person's own date.
  list: () => request('get', `/boards?today=${todayISO()}`),
  get: (id) => request('get', `/boards/${id}`),
  create: (body) => request('post', '/boards', body),
  createList: (boardId, body) => request('post', `/boards/${boardId}/lists`, body),
  updateList: (id, body) => request('patch', `/lists/${id}`, body),
  applyTemplate: (boardId, body) => request('post', `/boards/${boardId}/template`, body),
  // The Viewers a board is shared with: each answers { viewers }.
  viewers: (boardId) => request('get', `/boards/${boardId}/viewers`),
  share: (boardId, userId, clientMutationId) => request('put', `/boards/${boardId}/viewers/${encodeURIComponent(userId)}`, { clientMutationId }),
  // Saved views: personal or shared with everyone who can open the board.
  views: (boardId) => request('get', `/boards/${boardId}/views`),
  createView: (boardId, body) => request('post', `/boards/${boardId}/views`, body),
  updateView: (boardId, viewId, body) => request('patch', `/boards/${boardId}/views/${encodeURIComponent(viewId)}`, body),
  removeView: (boardId, viewId) => request('delete', `/boards/${boardId}/views/${encodeURIComponent(viewId)}`),
  unshare: (boardId, userId, clientMutationId) => request('delete', `/boards/${boardId}/viewers/${encodeURIComponent(userId)}`, { clientMutationId }),
};
