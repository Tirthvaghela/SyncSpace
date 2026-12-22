// The board this person last opened, so the rail's Calendar link can open that board's Calendar.
// Per person and per browser; a convenience only. Storage may be unavailable (private windows,
// blocked site data), and then there is simply no last board. Access is still checked when the
// board opens: a board that is gone or no longer shared shows its usual page.
const key = (userId) => `syncspace.lastBoard.${userId}`;

export function rememberBoard(userId, boardId) {
  if (!userId || !boardId) return;
  try { localStorage.setItem(key(userId), boardId); } catch { /* not remembered */ }
}

export function lastBoard(userId) {
  if (!userId) return null;
  try { return localStorage.getItem(key(userId)); } catch { return null; }
}
