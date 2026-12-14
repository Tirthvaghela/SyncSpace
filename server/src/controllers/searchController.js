import { search } from '../services/searchService.js';
import { readSearch } from '../validators/search.js';

// GET /api/search: { cards: { items, next }, comments: { items, next } } (or one of them).
export async function getSearch(req, res) {
  // Results depend on the person and change as boards change: never stored by any cache.
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, message: 'OK', data: await search(req.user, readSearch(req.query)) });
}
