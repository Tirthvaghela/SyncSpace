import { create } from 'zustand';
import { announce } from '../lib/announce.js';
import { byPosition, positionFor } from '../lib/fractional.js';
import { newId } from '../lib/ids.js';
import { withReaction } from '../lib/reactions.js';
import { boardsApi } from '../services/api/boards.js';
import { cardsApi } from '../services/api/cards.js';
import { commentsApi } from '../services/api/comments.js';
import { joinBoard, leaveBoard } from '../services/realtime/connection.js';
import { mutate, outboxSession, reapplyOutbox } from '../services/realtime/mutations.js';
import { toast } from './uiStore.js';
import { memberById } from './workspaceStore.js';

const collapsedKey = (id) => `syncspace.collapsed.${id}`;
function readCollapsed(board, lists) {
  try {
    const saved = JSON.parse(localStorage.getItem(collapsedKey(board.id)));
    if (saved) return saved;
  } catch { /* fall through to defaults */ }
  return Object.fromEntries(lists.filter((l) => l.collapsed).map((l) => [l.id, true]));
}
const keyed = (items) => Object.fromEntries(items.map((item) => [item.id, item]));
const failed = (error) => toast({ err: true, text: error.message }, 7000);

const isGone = (error) => error.status === 403 || error.status === 404;
const EMPTY = { board: null, lists: [], cards: {}, comments: {}, conflict: null, selecting: false, selected: [] };

// Not in the store because nothing renders them.
let highestSeen = 0; // newest version of the active board we have heard of
let opening = 0; // changes whenever a board is opened or left
let refetching = null; // { id, promise }
let gapTimer = null;

export const NO_FILTERS = { users: [], priorities: [], dueThisWeek: false };

export const useBoardStore = create((set, get) => {
  const patchCard = (id, changes) => {
    const card = get().cards[id];
    if (card) set({ cards: { ...get().cards, [id]: { ...card, ...changes } } });
  };
  const place = (id, { listId, position }) =>
    patchCard(id, { listId, position, done: get().lists.find((l) => l.id === listId)?.stage === 'done' });
  const patchList = (id, changes) => set({ lists: get().lists.map((l) => (l.id === id ? { ...l, ...changes } : l)) });
  const patchComments = (cardId, fn, delta = 0) => {
    const current = get().comments[cardId];
    if (current) set({ comments: { ...get().comments, [cardId]: fn(current) } });
    const card = get().cards[cardId];
    if (card && delta) patchCard(cardId, { commentCount: Math.max(0, card.commentCount + delta) });
  };
  const addComment = (comment) => patchComments(comment.cardId, (list) => [...list, comment], 1);
  const dropComment = (comment) => {
    const known = get().comments[comment.cardId];
    if (known && !known.some((c) => c.id === comment.id)) return;
    patchComments(comment.cardId, (list) => list.filter((c) => c.id !== comment.id), -1);
  };

  return {
    status: {}, // cardId -> 'saving' | 'queued'
    loadState: 'loading', // 'loading' | 'ready' | 'error' | 'forbidden' | 'missing' | 'revoked'
    error: null,
    activeId: null, // the board on screen; `board` may be a cached one
    board: null,
    lists: [],
    cards: {},
    comments: {},
    sending: {}, // comments not yet confirmed by the server
    collapsed: {},
    pulses: {},
    conflict: null,
    queued: 0,
    openCardId: null,
    dragging: false,
    filters: NO_FILTERS,
    selecting: false,
    selected: [],

    async open(id) {
      const turn = ++opening;
      clearTimeout(gapTimer);
      highestSeen = 0;
      const cached = get().board?.id === id;
      set({ activeId: id, loadState: cached ? 'ready' : 'loading', error: null, ...(!cached && { ...EMPTY, filters: NO_FILTERS }) });
      // Both at once: whichever finishes second notices if the other has newer data.
      joinBoard(id);
      try {
        await get().fetch(id);
      } catch (error) {
        if (turn !== opening) return;
        if (isGone(error)) get().deny(id, error);
        else if (get().board?.id !== id) set({ loadState: 'error', error: error.message });
      }
    },
    // Loads until the snapshot is at least as new as every event already received.
    async fetch(id) {
      const turn = opening;
      for (let tries = 0; tries < 5; tries += 1) {
        const { board, lists, cards } = await boardsApi.get(id);
        if (turn !== opening) return false;
        if (board.version >= highestSeen || tries === 4) {
          const { comments } = get().board?.id === id ? get() : EMPTY;
          set({ board, lists: lists.sort(byPosition), cards: keyed(cards), comments, collapsed: readCollapsed(board, lists), loadState: 'ready', error: null });
          reapplyOutbox();
          get().checkGap();
          return true;
        }
      }
      return false;
    },
    // Reloads the board on screen. Returns whether it is now up to date.
    async refetch() {
      const id = get().activeId;
      if (!id) return false;
      if (refetching?.id === id) return refetching.promise;
      const promise = get().fetch(id)
        .then((loaded) => {
          const { openCardId, activeId } = get();
          if (!loaded || activeId !== id) return false;
          set({ comments: {} });
          if (openCardId) get().loadComments(openCardId).catch(() => {});
          return true;
        })
        .catch((error) => {
          if (isGone(error)) get().deny(id, error);
          return false;
        })
        .finally(() => { if (refetching?.promise === promise) refetching = null; });
      refetching = { id, promise };
      return promise;
    },
    // Access ended, or the board is gone: stop showing it, cached or not.
    deny(id, { status, message }) {
      if (get().board?.id === id) set(EMPTY);
      if (get().activeId === id) set({ loadState: status === 403 ? 'forbidden' : 'missing', error: message });
    },
    // The board was just unshared from this person (board:unshared): stop showing it at once;
    // the board page then goes back to the board list.
    revoke(id) {
      if (get().board?.id === id) set(EMPTY);
      if (get().activeId === id) set({ loadState: 'revoked', error: null });
    },
    leave(id) {
      opening += 1;
      clearTimeout(gapTimer);
      set({ activeId: null });
      leaveBoard(id);
    },
    // `version` from board:join. Returns 'same' or 'refetched', or 'failed'.
    async acknowledge(id, version) {
      const { board, activeId, refetch } = get();
      if (activeId !== id) return 'same';
      const behind = board?.id !== id ? null : version !== board.version;
      highestSeen = Math.max(highestSeen, version);
      if (!behind) return 'same'; // equal, or the first load is still running and will check
      // A snapshot taken after joining can already be newer than the acknowledgement.
      if (version < board.version) highestSeen = version;
      if (await refetch()) return 'refetched';
      return ['forbidden', 'missing'].includes(get().loadState) ? 'denied' : 'failed';
    },
    // Only events and snapshots advance the version. Responses to our own writes must not,
    // because they would step over changes we never received.
    seenVersion(version) {
      if (!Number.isInteger(version)) return;
      highestSeen = Math.max(highestSeen, version);
      const { board, activeId } = get();
      if (board?.id === activeId && version === board.version + 1) set({ board: { ...board, version } });
      get().checkGap();
    },
    checkGap(delay = 250) {
      clearTimeout(gapTimer);
      const { board, activeId } = get();
      if (!board || board.id !== activeId || board.version >= highestSeen) return;
      gapTimer = setTimeout(async () => {
        if (!(await get().refetch())) get().checkGap(3000);
      }, delay);
    },

    listName: (id) => get().lists.find((l) => l.id === id)?.name ?? 'another list',
    cardsIn: (listId) => Object.values(get().cards).filter((c) => c.listId === listId).sort(byPosition),
    pulse(id, color) {
      set({ pulses: { ...get().pulses, [id]: color } });
      setTimeout(() => {
        const pulses = { ...get().pulses };
        delete pulses[id];
        set({ pulses });
      }, 1150);
    },
    setConflict: (conflict) => set({ conflict }),
    setFilters: (changes) => set({ filters: { ...get().filters, ...changes } }),
    setSelecting: (selecting) => set({ selecting, selected: [] }),
    toggleSelected(id) {
      const { selected } = get();
      set({ selected: selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id] });
    },

    // Applied from the server or other people.
    // A late answer for a board we left must not land on the one we are on.
    putCard(card) { if (card.boardId === get().board?.id) set({ cards: { ...get().cards, [card.id]: card } }); },
    removeCard(id) {
      const cards = { ...get().cards };
      delete cards[id];
      set({ cards, selected: get().selected.filter((x) => x !== id) });
    },
    putList(list) { if (list.boardId === get().board?.id) set({ lists: [...get().lists.filter((l) => l.id !== list.id), list].sort(byPosition) }); },
    rebalance(items) {
      const cards = { ...get().cards };
      items.forEach(({ id, position }) => { if (cards[id]) cards[id] = { ...cards[id], position }; });
      set({ cards });
    },
    putComment(comment, delta) {
      if (delta) addComment(comment);
      else patchComments(comment.cardId, (list) => list.map((c) => (c.id === comment.id ? comment : c)));
    },
    dropComment,

    moveCard(id, listId, beforeId, { quiet = false } = {}) {
      const { cards, cardsIn, listName } = get();
      const card = cards[id];
      if (!card || beforeId === id) return;
      const order = cardsIn(listId);
      const index = order.findIndex((c) => c.id === id);
      if (card.listId === listId && (order[index + 1]?.id ?? null) === (beforeId ?? null)) return;
      const fromName = listName(card.listId);
      const toName = listName(listId);
      const from = { listId: card.listId, position: card.position };
      const to = { listId, position: positionFor(order, beforeId, id) };
      const { moveTo } = get();
      moveTo(id, to, from, {
        onQueued: () => announce(`${id} moved to ${toName}. Offline, change queued.`),
        onDone: () => !quiet && toast({
          text: `Moved ${id} to ${toName}`, action: 'Undo',
          run: () => { moveTo(id, from, to); announce(`Undone. ${id} back in ${fromName}.`); },
        }),
        onReject: (error) => {
          toast({
            err: true, action: 'Retry', run: () => get().moveCard(id, listId, beforeId),
            text: `Couldn't move ${id} to ${toName}. ${error.message.replace(/\.$/, '')}, so it's back in ${fromName}.`,
          }, 7000);
          announce(`Move rejected. ${id} returned to ${fromName}.`);
        },
      });
    },
    moveTo: (id, to, from, handlers = {}) => mutate({
      cardId: id, apply: () => place(id, to), revert: () => place(id, from),
      send: (clientMutationId) => cardsApi.move(id, { ...to, clientMutationId }), onReject: failed, ...handlers,
    }),
    updateCard(id, changes) {
      const card = get().cards[id];
      const before = Object.fromEntries(Object.keys(changes).map((key) => [key, card[key]]));
      mutate({
        cardId: id, apply: () => patchCard(id, changes), revert: () => patchCard(id, before),
        send: (clientMutationId) => cardsApi.update(id, { changes, clientMutationId }), onReject: failed,
      });
    },
    deleteCards(ids) {
      ids.forEach((id) => {
        const card = get().cards[id];
        mutate({
          cardId: id, apply: () => get().removeCard(id), revert: () => get().putCard(card),
          send: (clientMutationId) => cardsApi.remove(id, clientMutationId), onReject: failed,
        });
      });
    },
    addCard(listId, title) {
      const tempId = newId('new');
      const { board } = get();
      const position = positionFor(get().cardsIn(listId), null);
      const draft = { id: tempId, boardId: board.id, listId, position, title, description: '', labels: [], priority: 'medium', dueDate: null, assigneeIds: [], checklist: [], commentCount: 0, pending: true };
      mutate({
        cardId: tempId, apply: () => get().putCard(draft), revert: () => get().removeCard(tempId),
        send: (clientMutationId) => cardsApi.create(board.id, { listId, title, position, clientMutationId }),
        onDone: ({ card }) => {
          get().removeCard(tempId);
          get().putCard(card);
          announce(`Card ${card.id} added to ${get().listName(listId)}.`);
        },
        onReject: failed,
      });
    },
    addList(name) {
      const { board, lists } = get();
      const list = { id: newId('list'), boardId: board.id, name, position: Math.max(0, ...lists.map((l) => l.position)) + 1, archived: false };
      mutate({
        apply: () => get().putList(list), revert: () => set({ lists: get().lists.filter((l) => l.id !== list.id) }),
        send: (clientMutationId) => boardsApi.createList(board.id, { id: list.id, name, clientMutationId }), onReject: failed,
      });
    },
    updateList(id, changes) {
      const list = get().lists.find((l) => l.id === id);
      const before = Object.fromEntries(Object.keys(changes).map((key) => [key, list[key]]));
      mutate({
        apply: () => patchList(id, changes), revert: () => patchList(id, before),
        send: (clientMutationId) => boardsApi.updateList(id, { ...changes, clientMutationId }), onReject: failed,
      });
    },
    archiveList(id) {
      const name = get().listName(id);
      get().updateList(id, { archived: true });
      toast({ text: `Archived list "${name}"`, action: 'Undo', run: () => get().updateList(id, { archived: false }) });
    },
    // With `value`, sets that state; without, flips it. Asking for the state a list is already
    // in changes nothing, so callers in effects cannot start an update loop.
    toggleCollapsed(id, value) {
      const next = value ?? !get().collapsed[id];
      if (Boolean(get().collapsed[id]) === next) return;
      const collapsed = { ...get().collapsed, [id]: next };
      set({ collapsed });
      try { localStorage.setItem(collapsedKey(get().board.id), JSON.stringify(collapsed)); } catch { /* not remembered */ }
    },

    async loadComments(cardId) {
      const items = await commentsApi.list(cardId);
      // Keep comments sent while this request was in flight.
      const known = new Set(items.map((c) => c.id));
      const unsent = Object.values(get().sending).filter((c) => c.cardId === cardId && !known.has(c.id));
      set({ comments: { ...get().comments, [cardId]: [...items, ...unsent] } });
    },
    addComment(cardId, author, text) {
      const comment = { id: newId('c'), cardId, authorId: author.id, createdAt: null, text, reply: /^@\w+/.test(text), edited: false, reactions: [] };
      const settle = () => {
        const sending = { ...get().sending };
        delete sending[comment.id];
        set({ sending });
      };
      mutate({
        cardId,
        apply() {
          set({ sending: { ...get().sending, [comment.id]: comment } });
          if (!get().comments[cardId]?.some((c) => c.id === comment.id)) addComment(comment);
        },
        revert() { settle(); dropComment(comment); },
        send: (clientMutationId) => commentsApi.create(cardId, { id: comment.id, text, reply: comment.reply, clientMutationId }),
        onDone(result) {
          settle();
          // Replace or append: a list requested before sending may have just arrived.
          patchComments(cardId, (list) => [...list.filter((c) => c.id !== comment.id), result.comment]);
          // The server decides who may be notified, so ask it rather than guess from the text.
          const names = result.mentioned.map((id) => memberById(id)?.firstName).filter(Boolean);
          if (names.length) toast({ text: `${names.join(', ')} ${names.length > 1 ? 'were' : 'was'} notified` }, 3000);
        },
        onReject: failed,
      });
    },
    editComment(comment, text) {
      const replace = (next) => patchComments(comment.cardId, (list) => list.map((c) => (c.id === comment.id ? next : c)));
      mutate({
        cardId: comment.cardId, apply: () => replace({ ...comment, text, edited: true }), revert: () => replace(comment),
        send: (clientMutationId) => commentsApi.update(comment.id, { text, clientMutationId }), onReject: failed,
      });
    },
    // Adds (on) or removes the person's reaction. Applied to the comment as it is now, so an edit
    // or another person's reaction arriving meanwhile is kept.
    reactToComment(comment, emoji, userId, on) {
      const set = (value) => patchComments(comment.cardId, (list) => list.map((c) => (c.id === comment.id ? { ...c, reactions: withReaction(c.reactions, emoji, userId, value) } : c)));
      mutate({
        cardId: comment.cardId, apply: () => set(on), revert: () => set(!on),
        send: (clientMutationId) => commentsApi.react(comment.id, { emoji, on, clientMutationId }),
        onDone: (result) => patchComments(comment.cardId, (list) => list.map((c) => (c.id === comment.id ? { ...c, reactions: result.comment.reactions } : c))),
        onReject: failed,
      });
    },
    // The delete is sent only after the undo window, so Undo really restores the comment.
    deleteComment(comment) {
      const index = get().comments[comment.cardId].findIndex((c) => c.id === comment.id);
      const restore = () => patchComments(comment.cardId, (list) => [...list.slice(0, index), comment, ...list.slice(index)], 1);
      const session = outboxSession();
      let undone = false;
      dropComment(comment);
      toast({ text: 'Comment deleted', action: 'Undo', run: () => { undone = true; restore(); } });
      setTimeout(() => {
        if (undone || session !== outboxSession()) return; // never sent as someone else
        mutate({
          cardId: comment.cardId, apply: () => dropComment(comment), revert: restore,
          send: (clientMutationId) => commentsApi.remove(comment.id, clientMutationId), onReject: failed,
        });
      }, 5000);
    },
  };
});

export function matches(card, { users, priorities, dueThisWeek }, isDueThisWeek) {
  if (users.length && !card.assigneeIds.some((id) => users.includes(id))) return false;
  if (priorities.length && !priorities.includes(card.priority)) return false;
  return !dueThisWeek || isDueThisWeek(card);
}
