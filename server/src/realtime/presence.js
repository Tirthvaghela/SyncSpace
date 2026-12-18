import { randomUUID } from 'node:crypto';
import { DISPLAY_ID_PATTERN } from '../models/constants.js';
import { Card, User } from '../models/index.js';
import { boardAccess, workspaceAccess } from '../services/boardService.js';
import { activeMembers, mayViewNow } from './publish.js';
import { workspaceRoom } from './registry.js';
import { logger } from '../utils/logger.js';

// Who is online in a workspace, and where, in the frontend's contract (README, "presence:update";
// client/src/services/realtime/presence.js and stores/presenceStore.js): one entry per open tab,
// { userId, tabId, boardId, cardId, location }, and `left: true` when a tab is gone. The client
// merges a person's tabs into one. Entries live in this process's memory only (one instance) and
// vanish with their socket, so a restart leaves nothing stale.
//
// Nothing a client sends about who or where it is is trusted: the user comes from the verified
// socket identity, the tab id is made here, the board must pass boardAccess, the card must be on
// that board, and the location text is written here in the client's own wording.
//
// Nothing is sent on the strength of an earlier check either. Every entry, `left` and snapshot
// goes only to people who are members of the workspace, with it active, at the moment of sending
// (activeMembers), and a board's place only to those who may open the board then (mayViewNow).
// A tab whose person no longer qualifies is taken out of the workspace when that is noticed.

export const PRESENCE_EVENT = 'presence:update';
// Per socket: 10 updates a second on average, up to 20 at once. A normal tab sends one per page.
export const PRESENCE_RATE = 10;
export const PRESENCE_BURST = 20;

const BOARD_ID = /^[a-f0-9]{24}$/;
const ONLINE = { boardId: null, cardId: null, location: 'Online' };
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The tabs shown by one Socket.io server: workspace id -> Map(socket -> tab).
const servers = new WeakMap();
function workspacesOf(nsp) {
  if (!servers.has(nsp)) servers.set(nsp, new Map());
  return servers.get(nsp);
}

/** An entry with the board and card left out, for people who may not open that board. */
export const reduced = (entry) => ({ ...entry, ...ONLINE });

const shownIn = (workspaces, workspaceId) => [...(workspaces.get(workspaceId)?.values() ?? [])];

/**
 * The tabs shown in the workspace, other than `except`, whose people are members of it with it
 * active right now. Any other tab found there is taken out (and the rest are told it left).
 */
async function memberTabs(workspaces, workspaceId, except) {
  const tabs = shownIn(workspaces, workspaceId).filter((t) => t !== except);
  if (!tabs.length) return [];
  const members = await activeMembers(workspaceId, [...new Set(tabs.map((t) => t.userId))]);
  for (const t of tabs) if (!members.has(t.userId) && t.workspaceId === workspaceId) t.hide();
  return tabs.filter((t) => members.has(t.userId) && t.workspaceId === workspaceId);
}

/**
 * Takes every tab of `userId` out of `workspaceId` at once, telling the people still in it that
 * those tabs left (src/realtime/membership.js calls it when someone is removed from the
 * workspace). Their later updates find no workspace and show nothing.
 */
export function hideMemberTabs(nsp, workspaceId, userId) {
  for (const tab of shownIn(workspacesOf(nsp), String(workspaceId))) if (tab.userId === String(userId)) tab.hide();
}

/**
 * After `userId`'s access to a board changed (src/realtime/membership.js, board sharing): each of
 * their tabs in `workspaceId` has its place checked again, so a board they may no longer open is
 * shown to the others as "Online", and gets a fresh snapshot, so what they see of the others'
 * places matches what they may open now. Resolves when done.
 */
export function refreshMemberTabs(nsp, workspaceId, userId) {
  const tabs = shownIn(workspacesOf(nsp), String(workspaceId)).filter((tab) => tab.userId === String(userId));
  return Promise.all(tabs.map((tab) => tab.refresh()));
}

// Where the tab is, from server data only. Anything that does not check out is just "Online".
async function placeOf(user, { boardId, cardId }) {
  if (typeof boardId !== 'string' || !BOARD_ID.test(boardId)) return ONLINE;
  let board;
  try {
    ({ board } = await boardAccess(user, boardId));
  } catch (error) {
    if (error.status === 403 || error.status === 404) return ONLINE;
    throw error;
  }
  const onBoard = typeof cardId === 'string' && DISPLAY_ID_PATTERN.test(cardId)
    && await Card.exists({ board: board._id, displayId: cardId });
  const card = onBoard ? cardId : null;
  // The same text the client writes (features/boards/BoardPage.jsx).
  return { boardId: String(board._id), cardId: card, location: card ? `Viewing ${card}` : `On ${board.name}` };
}

const samePlace = (a, b) => Boolean(a) && a.boardId === b.boardId && a.cardId === b.cardId && a.location === b.location;

/**
 * Tracks one connected socket's presence. Its updates are handled one at a time, in the order
 * they arrived, and everything it sends to others goes out in that order too, so a slow check can
 * never let an older place overwrite a newer one, and nothing about a tab follows its `left`.
 */
export function trackPresence(socket) {
  const { userId } = socket.data.identity;
  const workspaces = workspacesOf(socket.nsp);
  const tab = {
    socket,
    userId,
    tabId: `tab_${randomUUID()}`,
    workspaceId: null, // where this tab is shown, once it has sent a valid update
    entry: null,
    gone: false,
    tokens: PRESENCE_BURST,
    refilled: Date.now(),
    queue: Promise.resolve(), // incoming updates
    sending: Promise.resolve(), // what this tab sends to others
  };

  const withinRate = () => {
    const now = Date.now();
    tab.tokens = Math.min(PRESENCE_BURST, tab.tokens + ((now - tab.refilled) / 1000) * PRESENCE_RATE);
    tab.refilled = now;
    if (tab.tokens < 1) return false;
    tab.tokens -= 1;
    return true;
  };

  const send = (job) => {
    tab.sending = tab.sending.then(job).catch((error) => {
      logger.error('presence.send_failed', `Could not send presence: ${error.message}`);
    });
    return tab.sending;
  };

  // Takes this tab out of its workspace at once, and tells the people still in it, once.
  tab.hide = () => {
    if (!tab.entry) return;
    const { workspaceId } = tab;
    const left = { ...reduced(tab.entry), left: true };
    const tabs = workspaces.get(workspaceId);
    tabs?.delete(socket);
    if (tabs && !tabs.size) workspaces.delete(workspaceId);
    socket.leave(workspaceRoom(workspaceId));
    tab.entry = null;
    tab.workspaceId = null;
    send(async () => {
      for (const other of await memberTabs(workspaces, workspaceId, tab)) other.socket.emit(PRESENCE_EVENT, left);
    });
  };

  const show = (workspaceId, entry) => {
    if (tab.workspaceId !== workspaceId) tab.hide(); // a different workspace is now the active one
    tab.workspaceId = workspaceId;
    tab.entry = entry;
    if (!workspaces.has(workspaceId)) workspaces.set(workspaceId, new Map());
    workspaces.get(workspaceId).set(socket, tab);
    socket.join(workspaceRoom(workspaceId));
  };

  // Sends this tab's entry to the other tabs of the workspace (never back to itself). Where it
  // names a board, only people who may open that board see it; the other members see "Online".
  const announce = (workspaceId, entry) => send(async () => {
    if (tab.entry !== entry) return; // replaced or gone before its turn
    const recipients = await memberTabs(workspaces, workspaceId, tab);
    if (!recipients.length) return;
    const allowed = entry.boardId ? await mayViewNow(entry.boardId, [...new Set(recipients.map((t) => t.userId))]) : null;
    if (tab.entry !== entry) return; // left or moved on meanwhile: its newer state follows
    for (const other of recipients) {
      if (other.workspaceId === workspaceId) other.socket.emit(PRESENCE_EVENT, !allowed || allowed.has(other.userId) ? entry : reduced(entry));
    }
  });

  // Answers `hello` with one entry per other tab of the workspace, to this socket only. Who is
  // still a member, and which boards this person may open, is worked out first; the entries are
  // then read and sent in one go, so what is sent is what is current.
  const sendSnapshot = async (workspaceId) => {
    const checked = new Set();
    const members = new Set();
    const visible = new Map();
    for (;;) {
      if (tab.gone || tab.workspaceId !== workspaceId) return;
      const others = shownIn(workspaces, workspaceId).filter((t) => t !== tab);
      const users = [...new Set(others.map((t) => t.userId).filter((u) => !checked.has(u)))];
      const boards = [...new Set(others.map((t) => t.entry.boardId).filter((b) => b && !visible.has(b)))];
      if (!users.length && !boards.length) {
        for (const other of others) {
          if (members.has(other.userId)) {
            const { entry } = other;
            socket.emit(PRESENCE_EVENT, !entry.boardId || visible.get(entry.boardId) ? entry : reduced(entry));
          }
        }
        return;
      }
      const [found, seen] = await Promise.all([
        users.length ? activeMembers(workspaceId, users) : new Map(),
        Promise.all(boards.map((boardId) => mayViewNow(boardId, [userId]))),
      ]);
      users.forEach((u) => { checked.add(u); if (found.has(u)) members.add(u); });
      boards.forEach((boardId, i) => visible.set(boardId, seen[i].has(userId)));
      // People found to be no longer members are taken out for everyone.
      for (const t of shownIn(workspaces, workspaceId)) if (checked.has(t.userId) && !members.has(t.userId)) t.hide();
    }
  };

  const handle = async (payload) => {
    if (!isObject(payload)) return;
    if (payload.left === true) {
      tab.hide();
      return;
    }
    const user = await User.findById(userId, { activeWorkspace: 1 });
    let workspaceId = null;
    if (user) {
      try {
        workspaceId = String((await workspaceAccess(user)).workspaceId);
      } catch (error) {
        if (error.status !== 403) throw error; // 403: no workspace, so nobody to be shown to
      }
    }
    if (tab.gone) return;
    if (!workspaceId) {
      tab.hide();
      return;
    }
    const place = await placeOf(user, payload);
    if (tab.gone) return;
    if (!(tab.workspaceId === workspaceId && samePlace(tab.entry, place))) {
      const entry = { userId, tabId: tab.tabId, ...place };
      show(workspaceId, entry);
      await announce(workspaceId, entry);
    }
    if (payload.hello === true) await sendSnapshot(workspaceId);
  };

  const enqueue = (payload) => {
    tab.queue = tab.queue.then(() => handle(payload)).catch((error) => {
      logger.error('presence.update_failed', `Could not update presence: ${error.message}`);
    });
    return tab.queue;
  };

  socket.on(PRESENCE_EVENT, (payload) => {
    if (tab.gone || !withinRate()) return; // over the limit: dropped, never sent on
    enqueue(payload);
  });

  // Checks this tab's place again, as if it had just sent it, and sends it a fresh snapshot: used
  // when the person's access to a board changed (refreshMemberTabs). Queued like any update.
  tab.refresh = () => enqueue({ boardId: tab.entry?.boardId ?? null, cardId: tab.entry?.cardId ?? null, hello: true });
  // Closing the tab, losing the network, token expiry, logout and password reset all end here.
  socket.on('disconnect', () => {
    tab.gone = true;
    tab.hide();
  });
}
