import attachments from './handlers/attachments.js';
import auth from './handlers/auth.js';
import boards from './handlers/boards.js';
import notes from './handlers/notes.js';
import search from './handlers/search.js';
import workspaces from './handlers/workspaces.js';
import { findBoard, HttpError } from './handlers/shared.js';
import { emitFromServer } from './broadcast.js';
import { useMockControl } from './control.js';
import { now, readDb, writeDb } from './db.js';

const REMEMBERED = 500;
const routes = [...auth, ...workspaces, ...boards, ...search, ...notes, ...attachments].map(([method, path, run, options = {}]) => ({
  method, run, options, pattern: new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`),
}));

// Key order must not make equal payloads look different.
const canonical = (value) => JSON.stringify(value, (key, v) =>
  (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

// Runs one request start to finish without awaiting.
export function handle({ method, path: url, body, userId, simulated = false }) {
  const db = readDb();
  // The query string, as the server's req.query (only GET /search uses one).
  const [path, search = ''] = url.split('?');
  const query = Object.fromEntries(new URLSearchParams(search));
  const route = routes.find((r) => r.method === method && r.pattern.test(path));
  if (!route) throw new HttpError(404, `Route not found: ${method} ${path}`);
  const user = db.users.find((u) => u.id === userId);
  if (!user && !route.options.open) throw new HttpError(401, 'Your session has ended. Log in again.');

  const events = [];
  const ctx = {
    db, user, body, query, simulated, now: now(),
    params: route.pattern.exec(path).slice(1).map(decodeURIComponent),
    // `to`: the user ids who may receive it, for events the server sends to people rather than rooms.
    emit: (event, payload, to) => events.push([event, payload, to]),
    rejectIfAsked() {
      if (simulated || !useMockControl.getState().rejectNext) return;
      useMockControl.setState({ rejectNext: false });
      throw new HttpError(409, 'The server rejected the change');
    },
  };

  // The same person repeating a clientMutationId gets the original result, without doing it
  // again. Only successes are remembered, so a failed request can be repeated.
  const { clientMutationId, ...payload } = body ?? {};
  const key = user && method !== 'GET' && clientMutationId ? `${user.id}:${clientMutationId}` : null;
  const fingerprint = key && `${method} ${path} ${canonical(payload)}`;
  db.mutations ??= {};
  const earlier = key && Object.hasOwn(db.mutations, key) ? db.mutations[key] : null;
  if (earlier) {
    if (earlier.fingerprint !== fingerprint) throw new HttpError(409, 'This clientMutationId was already used for a different request.');
    if (earlier.boardId) findBoard(ctx, earlier.boardId); // access may have ended since
    return structuredClone(earlier.result);
  }

  let result;
  try {
    result = route.run(ctx);
  } catch (error) {
    if (route.options.saveOnError) writeDb(db);
    throw error;
  }
  if (key) {
    db.mutations[key] = { fingerprint, result: result ?? null, boardId: ctx.boardId ?? null };
    const keys = Object.keys(db.mutations);
    keys.slice(0, Math.max(0, keys.length - REMEMBERED)).forEach((old) => delete db.mutations[old]);
  }
  if (method !== 'GET') writeDb(db);
  // Copies, as a network would give us.
  events.forEach(([event, data, to]) => emitFromServer(event, structuredClone(data), to));
  return structuredClone(result ?? null);
}
