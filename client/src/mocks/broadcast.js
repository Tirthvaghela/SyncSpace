import { userFromToken } from './adapter.js';
import { useMockControl } from './control.js';
import { readDb } from './db.js';
import { canViewBoard } from './handlers/shared.js';

// Stands in for Socket.io. BroadcastChannel carries events to the other open tabs, and each
// tab drops what a server would not have sent to it.
const channel = new BroadcastChannel('syncspace.mock');
const listeners = new Map();
const rooms = new Set();
let connected = true;
let active = true;
let getToken = () => null;

const me = () => userFromToken(getToken());
const canView = (boardId) => canViewBoard(readDb(), me(), boardId, { override: useMockControl.getState().role });

function mayReceive(event, payload) {
  if (/^(card|list|comment):/.test(event)) return rooms.has(payload.boardId) && canView(payload.boardId);
  if (event === 'notification:new') return payload.userId === me();
  if (event === 'presence:update') return !payload.boardId || canView(payload.boardId);
  return true;
}
export const deliver = (event, payload) => listeners.get(event)?.forEach((fn) => fn(payload));
// `to`, when given, lists the only users who may receive it (the server's user rooms).
export function receive(event, payload, to) {
  if (connected && (!to || to.includes(me())) && mayReceive(event, payload)) deliver(event, payload);
}
channel.onmessage = ({ data }) => receive(data.event, data.payload, data.to);

export function emitFromServer(event, payload, to) {
  channel.postMessage({ event, payload, to });
  receive(event, payload, to);
}

export function setMockConnection(state) {
  useMockControl.setState({ offline: state !== 'live' });
  connected = state === 'live';
  active = true;
  if (!connected) rooms.clear(); // a new connection starts in no room
  if (connected) deliver('connect');
  else deliver(state === 'reconnecting' ? 'reconnecting' : 'disconnect');
}

// What Socket.io reports when the server refuses the connection: it will not retry by itself.
export function refuseConnection() {
  connected = false;
  active = false;
  rooms.clear();
  deliver('connect_error', new Error('refused'));
}

function join({ boardId }, ack) {
  const { ignoreJoin, joinLatency, latency } = useMockControl.getState();
  if (ignoreJoin) return;
  // TODO(question): the form of a refused acknowledgement is a proposal, see README.
  const allowed = canView(boardId);
  const exists = readDb().boards.some((b) => b.id === boardId);
  setTimeout(() => {
    if (!connected) return;
    if (!allowed) {
      ack?.({ error: exists ? { status: 403, message: "You don't have permission to open this board." } : { status: 404, message: 'This board does not exist or was removed.' } });
      return;
    }
    rooms.add(boardId);
    ack?.({ version: readDb().boards.find((b) => b.id === boardId)?.version ?? 0 });
  }, joinLatency ?? latency);
}

export function createMockSocket(tokenGetter) {
  getToken = tokenGetter;
  connected = !useMockControl.getState().offline;
  active = true;
  rooms.clear();
  return {
    get connected() { return connected; },
    get active() { return active; },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      if (event === 'connect' && connected) queueMicrotask(fn);
    },
    emit(event, payload, ack) {
      if (!connected) return;
      if (event === 'board:join') join(payload, ack);
      else if (event === 'board:leave') rooms.delete(payload.boardId);
      else if (event === 'presence:update') channel.postMessage({ event, payload });
    },
    connect() { setMockConnection('live'); },
    disconnect() { listeners.clear(); rooms.clear(); },
  };
}
