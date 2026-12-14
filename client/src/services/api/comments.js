import { request } from './http.js';

export const commentsApi = {
  list: (cardId) => request('get', `/cards/${cardId}/comments`),
  create: (cardId, body) => request('post', `/cards/${cardId}/comments`, body),
  update: (id, body) => request('patch', `/comments/${id}`, body),
  // Sets (on: true) or clears the signed-in person's reaction: { comment, version }.
  react: (id, body) => request('put', `/comments/${id}/reactions`, body),
  remove: (id, clientMutationId) => request('delete', `/comments/${id}`, { clientMutationId }),
};
