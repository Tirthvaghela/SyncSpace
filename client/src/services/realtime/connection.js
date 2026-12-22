import { announce } from '../../lib/announce.js';
import { shortDate } from '../../lib/dates.js';
import { isOwnMutation } from '../../lib/ids.js';
import { refreshSession } from '../api/http.js';
import { closeSocket, getSocket } from '../socket/socket.js';
import { EVENTS } from '../socket/events.js';
import { useAttachmentStore } from '../../stores/attachmentStore.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useNotificationStore } from '../../stores/notificationStore.js';
import { usePresenceStore } from '../../stores/presenceStore.js';
import { isLive, toast, useUiStore } from '../../stores/uiStore.js';
import { memberById, useWorkspaceStore } from '../../stores/workspaceStore.js';
import { clearOutbox, resumeOutbox } from './mutations.js';
import { announcePresence, leavePresence, replyToPresence, startPresence } from './presence.js';

const JOIN_TIMEOUT = 5000;
let socket = null;
let everConnected = false;
let attempt = 0; // changes whenever the connection does, so stale answers are dropped
let failures = 0;
let retryTimer = null;

const who = (userId) => memberById(userId) ?? { firstName: 'Someone', initials: '?', color: 'var(--faint)' };
const board = () => useBoardStore.getState();
const setConnection = (state) => useUiStore.getState().setConnection(state);
const backoff = () => Math.min(30_000, 1000 * 2 ** (failures += 1));

// Resolves with { version }, { error: { status, message } } or { timeout: true }.
function requestJoin(boardId) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ timeout: true }), JOIN_TIMEOUT);
    socket.emit(EVENTS.boardJoin, { boardId }, (ack) => {
      clearTimeout(timer);
      resolve(Number.isInteger(ack?.version) ? ack : { error: ack?.error ?? { status: 500 } });
    });
  });
}

// Shows that we are not in the room, and keeps trying.
function retryRoomLater() {
  setConnection('offline');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(onConnect, backoff());
}

// Returns 'same', 'refetched', 'denied' or 'failed'.
async function settleJoin(boardId, ack) {
  if (ack.timeout) return 'failed';
  if (ack.error) {
    if (ack.error.status !== 403 && ack.error.status !== 404) return 'failed';
    board().deny(boardId, ack.error);
    return 'denied';
  }
  return board().acknowledge(boardId, ack.version);
}

// Called when a board opens. While disconnected, onConnect joins instead.
export async function joinBoard(boardId) {
  if (!socket || !isLive()) return;
  const current = attempt;
  const ack = await requestJoin(boardId);
  if (current !== attempt || board().activeId !== boardId) return;
  if ((await settleJoin(boardId, ack)) === 'failed' && current === attempt) retryRoomLater();
}
export const leaveBoard = (boardId) => socket?.emit(EVENTS.boardLeave, { boardId });

// Rejoin the room, refetch only when the version differs, then replay the backlog in order.
async function onConnect() {
  const current = ++attempt;
  clearTimeout(retryTimer);
  if (everConnected) setConnection('reconnecting');
  const boardId = board().activeId;
  let outcome = 'same';
  if (boardId) {
    const ack = await requestJoin(boardId);
    if (current !== attempt) return;
    outcome = board().activeId === boardId ? await settleJoin(boardId, ack) : 'same';
    if (current !== attempt) return;
    if (outcome === 'failed') {
      retryRoomLater();
      return;
    }
  }
  failures = 0;
  setConnection('live');
  announcePresence();
  // Another board may have been opened while this one was joining.
  const now = board().activeId;
  if (now && now !== boardId) joinBoard(now);
  const replayed = await resumeOutbox();
  if (!everConnected) {
    everConnected = true;
    return;
  }
  useNotificationStore.getState().load();
  // Members, my role and the boards I may open may have changed while the connection was down.
  useWorkspaceStore.getState().load().catch(() => {});
  useWorkspaceStore.getState().boardsMayHaveChanged();
  const changes = `${replayed} queued change${replayed === 1 ? '' : 's'} replayed.`;
  toast({ text: replayed ? `Reconnected. ${outcome === 'refetched' ? 'Board refetched and ' : ''}${changes}` : 'Reconnected. Board is up to date.' });
}

// Socket.io does not retry after the server refuses or closes a connection. The usual reason
// is an expired session, so get a new token first.
function recover() {
  const mine = socket;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    if (mine !== socket) return;
    try {
      await refreshSession();
      if (mine === socket) mine.connect();
    } catch (error) {
      if (mine !== socket) return;
      if (error.status === 401) useAuthStore.getState().clear();
      else recover();
    }
  }, backoff());
}

function onRemote(event, apply) {
  socket.on(event, (payload) => {
    if (payload.boardId !== board().activeId) return;
    const own = isOwnMutation(payload.clientMutationId);
    const loaded = board().board;
    // A snapshot that already contains this change must not be overwritten by it.
    if (!own && loaded?.id === payload.boardId && payload.version > loaded.version) apply(payload);
    board().seenVersion(payload.version);
  });
}

function describeChange(user, { previous, card }) {
  const tail = 'Their change was saved last, so you\'re now seeing their version.';
  if ('dueDate' in previous) {
    return `${user.firstName} changed the due date from ${shortDate(previous.dueDate) || 'none'} to ${shortDate(card.dueDate) || 'none'} a moment ago. ${tail}`;
  }
  return `${user.firstName} changed ${Object.keys(previous).join(', ')} a moment ago. ${tail}`;
}

function onCardUpdated(payload) {
  const { card, actorId } = payload;
  const store = board();
  const user = who(actorId);
  const mine = store.openCardId === card.id || store.status[card.id];
  store.putCard(card);
  store.pulse(card.id, user.color);
  if (actorId === useAuthStore.getState().user?.id) return; // same person, other tab
  if (mine) {
    store.setConflict({ cardId: card.id, userId: actorId, text: describeChange(user, payload) });
    toast({ user, text: `${user.firstName} updated this card`, action: 'View change', to: `/b/${card.boardId}/c/${card.id}` }, 8000);
  }
  announce(`${user.firstName} updated ${card.id}.`);
}

function onCardMoved({ card, rebalanced, actorId }) {
  const store = board();
  if (rebalanced) {
    store.rebalance(rebalanced);
    return;
  }
  if (store.status[card.id]) return; // our own write lands after this one and wins
  store.putCard(card);
  const user = who(actorId);
  store.pulse(card.id, user.color);
  if (actorId === useAuthStore.getState().user?.id) return;
  const text = `${user.firstName} moved ${card.id} to ${store.listName(card.listId)}`;
  toast({ user, text }, 3500);
  announce(`${text}.`);
}

function onNotification(item) {
  if (item.userId !== useAuthStore.getState().user?.id) return;
  useNotificationStore.getState().receive(item);
  const user = item.actorId ? who(item.actorId) : null;
  const text = `${user ? `${user.firstName} ` : ''}${item.text}${item.cardId ? ` ${item.cardId}` : ''}`;
  toast({ user, text, action: item.cardId ? 'Open card' : undefined, to: item.cardId ? `/b/${item.boardId}/c/${item.cardId}` : undefined }, 6000);
  announce(text);
}

// Members and board access (server: memberService.js, sharingService.js). Replacing or dropping a
// member is idempotent, so the echo of this tab's own change does nothing more.
const myId = () => useAuthStore.getState().user?.id;
const inMyWorkspace = (workspaceId) => workspaceId === useWorkspaceStore.getState().workspace?.id;

function onMemberUpdated({ workspaceId, member }) {
  if (!inMyWorkspace(workspaceId)) return;
  // My own role included: open board pages and board lists follow the new role.
  useWorkspaceStore.getState().putMember(member, myId());
  // My own name, changed in Settings in another tab.
  if (member.id === myId()) {
    const { role, ...profile } = member;
    useAuthStore.getState().setUser(profile);
  }
}

// Renamed in Settings, here or by another owner or admin: the rail badge and page headers follow
// without a reload. Only the public fields { id, name, slug, badge } arrive (server:
// workspaceSettingsService.js).
function onWorkspaceUpdated({ workspaceId, workspace }) {
  if (!inMyWorkspace(workspaceId) || workspace?.id !== workspaceId) return;
  useWorkspaceStore.getState().setWorkspace(workspace);
}

function onMemberRemoved({ workspaceId, userId }) {
  if (!inMyWorkspace(workspaceId)) return;
  // Removed, or left in another tab: no workspace any more, so back to onboarding.
  if (userId === myId()) useWorkspaceStore.getState().clear();
  else useWorkspaceStore.getState().dropMember(userId);
}

function onBoardShared({ boardId }) {
  useWorkspaceStore.getState().boardsMayHaveChanged();
  // The board refused a moment ago may open now.
  if (board().activeId === boardId && board().loadState === 'forbidden') board().open(boardId);
}

function onBoardUnshared({ boardId }) {
  useWorkspaceStore.getState().boardsMayHaveChanged();
  if (board().activeId === boardId) board().revoke(boardId);
}

export async function startRealtime() {
  await stopRealtime();
  setConnection('reconnecting');
  socket = await getSocket();
  const mine = socket;
  const drop = (state) => {
    attempt += 1;
    clearTimeout(retryTimer);
    setConnection(state);
  };
  socket.on('connect', onConnect);
  socket.on('disconnect', () => {
    drop('offline');
    usePresenceStore.getState().clear();
    if (mine === socket && !mine.active) recover();
  });
  socket.on('connect_error', (error) => {
    // The server answered 404 before the socket ever connected: it has no Socket.io endpoint.
    // Stop asking (no endless polling) and let writes go straight over HTTP. Any other failure
    // is a lost connection and keeps retrying. Signing in again checks once more.
    if (!everConnected && error?.description === 404) {
      attempt += 1;
      clearTimeout(retryTimer);
      mine.disconnect();
      setConnection('unavailable');
      return;
    }
    drop('reconnecting');
    if (mine === socket && !mine.active) recover();
  });
  socket.on('reconnecting', () => drop('reconnecting')); // mock only
  socket.io?.on('reconnect_attempt', () => drop('reconnecting'));
  socket.on(EVENTS.error, ({ message }) => toast({ err: true, text: message }));

  onRemote(EVENTS.cardCreated, ({ card, actorId }) => { board().putCard(card); board().pulse(card.id, who(actorId).color); });
  onRemote(EVENTS.cardUpdated, onCardUpdated);
  onRemote(EVENTS.cardMoved, onCardMoved);
  onRemote(EVENTS.cardDeleted, ({ cardId }) => board().removeCard(cardId));
  onRemote(EVENTS.listCreated, ({ list }) => board().putList(list));
  onRemote(EVENTS.listUpdated, ({ list }) => board().putList(list));
  onRemote(EVENTS.listMoved, () => board().refetch());
  onRemote(EVENTS.listDeleted, () => board().refetch());
  onRemote(EVENTS.commentCreated, ({ comment }) => board().putComment(comment, 1));
  onRemote(EVENTS.commentUpdated, ({ comment }) => board().putComment(comment, 0));
  onRemote(EVENTS.commentDeleted, ({ comment }) => board().dropComment(comment));
  onRemote(EVENTS.attachmentCreated, ({ attachment }) => useAttachmentStore.getState().put(attachment));
  onRemote(EVENTS.attachmentDeleted, ({ cardId, attachmentId }) => useAttachmentStore.getState().drop(cardId, attachmentId));

  socket.on(EVENTS.presence, (entry) => { usePresenceStore.getState().update(entry); replyToPresence(entry); });
  socket.on(EVENTS.notification, onNotification);
  socket.on(EVENTS.memberUpdated, onMemberUpdated);
  socket.on(EVENTS.memberRemoved, onMemberRemoved);
  socket.on(EVENTS.workspaceUpdated, onWorkspaceUpdated);
  socket.on(EVENTS.boardShared, onBoardShared);
  socket.on(EVENTS.boardUnshared, onBoardUnshared);
  startPresence((payload) => socket?.emit(EVENTS.presence, payload));
}

export async function stopRealtime() {
  leavePresence();
  clearOutbox();
  clearTimeout(retryTimer);
  everConnected = false;
  failures = 0;
  attempt += 1;
  socket = null;
  await closeSocket();
}

// "Try again": the socket may be up while only the room is missing.
export function reconnectNow() {
  if (socket?.connected) onConnect();
  else socket?.connect();
}
export const refreshRole = () => useWorkspaceStore.getState().load();
