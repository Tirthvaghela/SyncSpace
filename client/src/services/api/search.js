import { request } from './http.js';

// GET /api/search (README, "Search"): { cards, comments, notes }, each { items, next } (type=all),
// or the one group asked for by `type` ('cards', 'comments' or 'notes').
// `cursor` continues one type; pass the same q, type and limit with it.
export const searchApi = {
  search: ({ q, type = 'all', limit = 5, cursor }) => {
    const params = new URLSearchParams({ q, type, limit: String(limit), ...(cursor && { cursor }) });
    return request('get', `/search?${params}`);
  },
};
