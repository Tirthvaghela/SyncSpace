import { request } from './http.js';

// The notes REST API (README, "Live notes"). Content is edited live through
// services/realtime/noteSession.js, never sent here.
export const notesApi = {
  list: (boardId) => request('get', boardId ? `/notes?boardId=${encodeURIComponent(boardId)}` : '/notes'),
  get: (id) => request('get', `/notes/${id}`),
  create: (body) => request('post', '/notes', body),
  rename: (id, body) => request('patch', `/notes/${id}`, body),
  remove: (id, clientMutationId) => request('delete', `/notes/${id}`, { clientMutationId }),
  history: (id) => request('get', `/notes/${id}/history`),
  restore: (id, snapshotId, clientMutationId) => request('post', `/notes/${id}/history/${snapshotId}/restore`, { clientMutationId }),
};
