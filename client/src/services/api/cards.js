import { request } from './http.js';

// A guard against a server that never stops paging: 500 pages of 200 cards.
const MAX_PAGES = 500;

export const cardsApi = {
  create: (boardId, body) => request('post', `/boards/${boardId}/cards`, body),
  update: (id, body) => request('patch', `/cards/${id}`, body),
  move: (id, body) => request('patch', `/cards/${id}/move`, body),
  remove: (id, clientMutationId) => request('delete', `/cards/${id}`, { clientMutationId }),
  activity: (id) => request('get', `/cards/${id}/activity`),
  // Every card assigned to me. The server sends them a page at a time ({ items, next }, at most
  // 200 each); this follows `next` until the end, so callers still get the whole list.
  mine: async () => {
    const cards = [];
    let after = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const { items, next } = await request('get', '/cards/mine', undefined, after ? { params: { after } } : undefined);
      cards.push(...items);
      if (!next) return cards;
      after = next;
    }
    return cards;
  },
};
