// How this person last looked at a board: its view (Board, Table, Calendar, Timeline) and its
// filters. Per person, per board and per browser; a convenience only. Storage may be unavailable
// (private windows, blocked site data), and then every board simply opens on Board, unfiltered.
// A link that names a view (?view=) always wins over the remembered one.
const key = (userId, boardId) => `syncspace.boardView.${userId}.${boardId}`;
const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string').slice(0, 50) : []);

export function readBoardView(userId, boardId) {
  if (!userId || !boardId) return {};
  try {
    const saved = JSON.parse(localStorage.getItem(key(userId, boardId)));
    if (!saved || typeof saved !== 'object') return {};
    const { view, filters } = saved;
    return {
      view: typeof view === 'string' ? view : undefined,
      filters: filters && typeof filters === 'object'
        ? { users: strings(filters.users), priorities: strings(filters.priorities), dueThisWeek: filters.dueThisWeek === true }
        : undefined,
    };
  } catch {
    return {};
  }
}

export function saveBoardView(userId, boardId, changes) {
  if (!userId || !boardId) return;
  try {
    localStorage.setItem(key(userId, boardId), JSON.stringify({ ...readBoardView(userId, boardId), ...changes }));
  } catch { /* not remembered */ }
}
