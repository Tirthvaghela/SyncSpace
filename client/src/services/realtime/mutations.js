import { newMutationId } from '../../lib/ids.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { canSend, useUiStore } from '../../stores/uiStore.js';

// The outbox: optimistic writes waiting for the server. A write never overtakes an earlier
// one to the same card, and list writes never overtake or are overtaken by anything.
const MAX_IN_FLIGHT = 6;
let items = [];
let paused = false; // the server could not be reached
let failures = 0;
let retryTimer = null;
let session = 0; // changes on sign-out, so old writes are never sent as someone else
let replay = null; // { pending, count, done } while a backlog is sent after reconnecting

const blocked = (item, index) => items.slice(0, index).some((e) => !e.cardId || !item.cardId || e.cardId === item.cardId);
const inFlight = () => items.filter((item) => item.inFlight).length;

function sync() {
  const waiting = paused || !canSend();
  const status = {};
  items.forEach((item) => {
    if (item.cardId && status[item.cardId] !== 'saving') status[item.cardId] = item.inFlight || !waiting ? 'saving' : 'queued';
  });
  useBoardStore.setState({ status, queued: waiting ? items.filter((item) => !item.inFlight).length : 0 });
}

function finishReplay() {
  const current = replay;
  replay = null;
  current?.done(current.count);
}

function pause() {
  if (!paused) {
    paused = true;
    failures += 1;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { paused = false; pump(); }, Math.min(30_000, 1000 * 2 ** failures));
  }
  finishReplay();
}

async function send(item) {
  item.inFlight = true;
  const startedIn = session;
  let result;
  let error = null;
  try {
    result = await item.send(item.id);
  } catch (caught) {
    error = caught;
  }
  if (startedIn !== session) return;
  item.inFlight = false;

  if (error?.status === 0) {
    // Kept in place. The same id is sent again, so the server can recognise a repeat.
    pause();
    sync();
    return;
  }
  items = items.filter((other) => other !== item);
  failures = 0;
  if (replay?.pending.delete(item)) {
    replay.count += 1;
    if (!replay.pending.size) finishReplay();
  }
  if (error) {
    item.revert();
    items.filter((other) => other.cardId === item.cardId).forEach((other) => other.apply());
    item.onReject?.(error);
    // Our access or the thing itself may be gone, so find out what we may still see.
    if (error.status === 403 || error.status === 404) useBoardStore.getState().refetch();
  } else {
    item.onDone?.(result);
  }
  pump();
}

function pump() {
  if (canSend() && !paused) {
    const limit = replay ? 1 : MAX_IN_FLIGHT;
    [...items].forEach((item, index) => {
      if (inFlight() < limit && !item.inFlight && !blocked(item, index)) send(item);
    });
  }
  sync();
}

// { cardId, apply, revert, send(clientMutationId), onDone, onReject, onQueued }
export function mutate(mutation) {
  const item = { ...mutation, id: newMutationId(), inFlight: false };
  item.apply();
  items.push(item);
  pump();
  if (paused || !canSend()) item.onQueued?.();
}

// After a refetch, put back what the server has not confirmed yet.
export const reapplyOutbox = () => items.forEach((item) => item.apply());

// Sends the backlog in order. Resolves with how many writes went out.
export function resumeOutbox() {
  clearTimeout(retryTimer);
  paused = false;
  failures = 0;
  if (!items.length) return Promise.resolve(0);
  return new Promise((done) => {
    finishReplay();
    replay = { pending: new Set(items), count: 0, done };
    pump();
  });
}

export const outboxSession = () => session;
export function clearOutbox() {
  session += 1;
  items = [];
  paused = false;
  failures = 0;
  clearTimeout(retryTimer);
  finishReplay();
  sync();
}

useUiStore.subscribe((state, before) => {
  if (state.connection === before.connection) return;
  // With no real-time server there is no room to rejoin, so anything queued goes out now.
  if (state.connection === 'unavailable') pump();
  else sync();
});

// Closing the page now would lose writes the server has not confirmed.
window.addEventListener('beforeunload', (event) => {
  if (items.length) event.preventDefault();
});
