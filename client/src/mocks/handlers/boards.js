import { forgetFile } from '../files.js';
import { authorize, boardView, canViewBoard, cardView, clean, fail, findBoard, findCard, membershipOf, notify, addLog, isMemberId, publicUser, publish, roleOf, sharedWith } from './shared.js';
import { uuid } from '../../lib/ids.js';
import { byPosition, needsRebalance } from '../../lib/fractional.js';
import { shortDate, todayISO } from '../../lib/dates.js';

// How a move reads in the activity log, as the server (cardService.js moveText): "back" for any
// earlier list in the board's own order, "reopened" for a card leaving a "done" list.
function moveText(id, from, to) {
  const back = from.position > to.position ? ' back' : '';
  if (from.stage === 'done' && to.stage !== 'done') return `reopened ${id}, moving it from ${from.name}${back} to ${to.name}`;
  return `moved ${id} from ${from.name}${back} to ${to.name}`;
}

const TEMPLATES = {
  sprint: ['Backlog', 'To do', 'In progress', 'Review', 'Done'],
  bugs: ['New', 'Confirmed', 'Fixing', 'Verified'],
  content: ['Ideas', 'Drafting', 'Editing', 'Scheduled'],
  blank: ['List 1', 'List 2', 'List 3'],
};
const STAGES = { 'In progress': 'progress', Review: 'review', Done: 'done', Fixing: 'progress', Verified: 'done', Drafting: 'progress', Editing: 'review', Scheduled: 'done' };
const PRIORITIES = ['low', 'medium', 'high', 'urgent'];
// As the server (models/constants.js REACTIONS, BOARD_VIEWS and the saved view limits).
const REACTIONS = ['👍', '❤️', '🎉', '😄', '👀', '🚀'];
const VIEWS = ['board', 'table', 'calendar', 'timeline', 'workload'];
const MAX_OWN_VIEWS = 20;
const MAX_SHARED_VIEWS = 30;
const VIEW_GONE = 'This saved view was removed.';
const NOT_YOUR_VIEW = 'You can only change your own saved views.';
const NO_PERMISSION = "You don't have permission to do that.";

// Saved board views, read as the server does (validators/boardView.js).
function readViewFields(body, { partial }) {
  const out = {};
  const bad = (message) => fail(400, message);
  const allowed = partial ? ['name', 'shared', 'view', 'filters'] : ['id', 'name', 'shared', 'view', 'filters'];
  const unknown = Object.keys(body).find((k) => !allowed.includes(k));
  if (unknown !== undefined) bad(`Unsupported field: ${unknown}.`);
  if (!partial || body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) bad('Name the view, up to 40 characters.');
    out.name = name;
  }
  if (body.shared !== undefined) { if (typeof body.shared !== 'boolean') bad('Say whether the view is shared.'); out.shared = body.shared; }
  if (body.view !== undefined) { if (!VIEWS.includes(body.view)) bad('Choose a view: board, table, calendar, timeline or workload.'); out.view = body.view; }
  if (body.filters !== undefined) {
    const f = body.filters;
    const FILTERS = 'Check the filters and try again.';
    if (!f || typeof f !== 'object' || Array.isArray(f) || Object.keys(f).some((k) => !['users', 'priorities', 'dueThisWeek'].includes(k))) bad(FILTERS);
    const { users = [], priorities = [], dueThisWeek = false } = f;
    if (!Array.isArray(users) || users.length > 50 || users.some((u) => typeof u !== 'string')) bad(FILTERS);
    if (!Array.isArray(priorities) || priorities.some((p) => !PRIORITIES.includes(p)) || typeof dueThisWeek !== 'boolean') bad(FILTERS);
    out.filters = { users: [...new Set(users)], priorities: PRIORITIES.filter((p) => priorities.includes(p)), dueThisWeek };
  }
  if (partial && !Object.keys(out).length) bad('Nothing to change.');
  return out;
}
const mayShare = (ctx) => ['owner', 'admin', 'member'].includes(roleOf(ctx));
function savedView(ctx, board) {
  const view = (ctx.db.boardViews ?? []).find((v) => v.id === ctx.params[1] && v.boardId === board.id);
  if (!view || (!view.shared && view.ownerId !== ctx.user.id)) fail(404, VIEW_GONE);
  return view;
}
function viewLimits(ctx, board, { shared, except }) {
  const others = ctx.db.boardViews.filter((v) => v.boardId === board.id && v.id !== except);
  if (shared && others.filter((v) => v.shared).length >= MAX_SHARED_VIEWS) fail(409, `This board already has ${MAX_SHARED_VIEWS} shared views.`);
  if (others.filter((v) => v.ownerId === ctx.user.id).length >= MAX_OWN_VIEWS) fail(409, `You can keep up to ${MAX_OWN_VIEWS} saved views on a board.`);
}

const addLists = (ctx, boardId, template) => TEMPLATES[template].forEach((name, i) => {
  ctx.db.lists.push({ id: uuid(), boardId, name, position: i + 1, archived: false, stage: STAGES[name] });
});
const listOn = (db, board, id) => db.lists.find((l) => l.id === id && l.boardId === board.id) ?? fail(400, 'That list no longer exists.');
const visibleBoards = (ctx) => {
  const workspaceId = membershipOf(ctx.db, ctx.user.id)?.workspaceId;
  return ctx.db.boards.filter((b) => b.workspaceId === workspaceId && (roleOf(ctx) !== 'viewer' || sharedWith(b, ctx.user.id)));
};

const MEMBER_GONE = 'This person is not a member of this workspace.';
// The board, if this person may manage who it is shared with (owners and admins).
function managedBoard(ctx) {
  const board = findBoard(ctx, ctx.params[0]);
  if (!['owner', 'admin'].includes(roleOf(ctx))) fail(403, "You don't have permission to do that.");
  return board;
}
// The people the board is shared with who are still Viewers, as GET /workspace lists members.
const viewersOf = (db, board) => (board.viewerIds ?? [])
  .filter((id) => db.memberships.some((m) => m.userId === id && m.workspaceId === board.workspaceId && m.role === 'viewer'))
  .map((id) => ({ ...publicUser(db.users.find((u) => u.id === id)), role: 'viewer' }));

function findList(ctx) {
  const list = ctx.db.lists.find((l) => l.id === ctx.params[0]) ?? fail(404, 'This list does not exist or was removed.');
  return { list, board: findBoard(ctx, list.boardId, 'list:edit') };
}

const isCalendarDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

const VALIDATORS = {
  title: (v) => clean(v).length > 0 && clean(v).length <= 200,
  description: (v) => typeof v === 'string' && v.length <= 50_000,
  priority: (v) => PRIORITIES.includes(v),
  // Calendar dates that exist, as the server's isCalendarDate (server/src/models/constants.js).
  startDate: (v) => v === null || isCalendarDate(v),
  dueDate: (v) => v === null || isCalendarDate(v),
  labels: (v) => Array.isArray(v) && v.length <= 10 && v.every((l) => /^[a-z0-9-]{1,24}$/.test(l)),
  assigneeIds: (v, db, board) => Array.isArray(v) && v.every((id) => isMemberId(db, board, id)),
  checklist: (v) => Array.isArray(v) && v.length <= 100 && v.every((i) => i.id && clean(i.text) && typeof i.done === 'boolean'),
};

function describe(before, after, key) {
  if (key === 'dueDate') return `changed due date ${shortDate(before) || 'none'} → ${shortDate(after) || 'none'}`;
  if (key === 'startDate') return `changed start date ${shortDate(before) || 'none'} → ${shortDate(after) || 'none'}`;
  if (key === 'priority') return `changed priority to ${after}`;
  if (key === 'checklist') {
    const toggled = after.find((i) => before.some((b) => b.id === i.id && b.done !== i.done));
    return toggled ? `${toggled.done ? 'checked' : 'unchecked'} "${toggled.text}"` : 'edited the checklist';
  }
  return `changed the ${key === 'assigneeIds' ? 'assignees' : key}`;
}

function mentions(ctx, card, board, text, skip = '') {
  const names = (value) => new Set([...value.matchAll(/@(\w+)/g)].map((m) => m[1]));
  const wanted = names(text);
  const already = names(skip);
  return ctx.db.users.filter((u) => wanted.has(u.firstName) && !already.has(u.firstName) && u.id !== ctx.user.id && canViewBoard(ctx.db, u.id, board.id)).map((u) => {
    notify(ctx, u.id, { type: 'mention', cardId: card.id, boardId: board.id, text: 'mentioned you in', quote: text });
    return u.id;
  });
}

export default [
  ['GET', '/boards', (ctx) => visibleBoards(ctx).map((board) => {
    const { db } = ctx;
    const cards = db.cards.filter((c) => c.boardId === board.id);
    const stage = (name) => cards.filter((c) => db.lists.find((l) => l.id === c.listId)?.stage === name).length;
    // Overdue: not done and due before the person's today (?today=, as the server reads it).
    const today = /^\d{4}-\d{2}-\d{2}$/.test(ctx.query.today ?? '') ? ctx.query.today : todayISO();
    const overdue = cards.filter((c) => c.dueDate && c.dueDate < today && db.lists.find((l) => l.id === c.listId)?.stage !== 'done').length;
    return { ...boardView(ctx, board), counts: { total: cards.length, done: stage('done'), review: stage('review'), progress: stage('progress'), overdue } };
  })],
  ['POST', '/boards', (ctx) => {
    authorize(ctx, 'board:create');
    const name = clean(ctx.body.name);
    if (!name || name.length > 80 || !Object.hasOwn(TEMPLATES, ctx.body.template)) fail(400, 'Give the board a name and pick a template.');
    const board = { id: uuid(), workspaceId: membershipOf(ctx.db, ctx.user.id).workspaceId, name, startDate: null, endDate: null, version: 1, sharedWithGuests: false, viewerIds: [] };
    ctx.db.boards.push(board);
    addLists(ctx, board.id, ctx.body.template);
    return boardView(ctx, board);
  }],
  ['GET', '/boards/:id', (ctx) => {
    const board = findBoard(ctx, ctx.params[0]);
    return {
      board: boardView(ctx, board),
      lists: ctx.db.lists.filter((l) => l.boardId === board.id),
      cards: ctx.db.cards.filter((c) => c.boardId === board.id).map((c) => cardView(ctx.db, c)),
    };
  }],
  ['POST', '/boards/:id/template', (ctx) => {
    const board = findBoard(ctx, ctx.params[0], 'list:edit');
    if (!Object.hasOwn(TEMPLATES, ctx.body.template)) fail(400, 'Unknown template.');
    if (ctx.db.cards.some((c) => c.boardId === board.id)) fail(409, 'This board already has cards.');
    ctx.db.lists = ctx.db.lists.filter((l) => l.boardId !== board.id);
    addLists(ctx, board.id, ctx.body.template);
    publish(ctx, board, 'list:moved', { reload: true });
    return null;
  }],
  ['POST', '/boards/:id/lists', (ctx) => {
    const board = findBoard(ctx, ctx.params[0], 'list:edit');
    const name = clean(ctx.body.name);
    if (!name || name.length > 60) fail(400, 'Give the list a name of up to 60 characters.');
    if (ctx.db.lists.some((l) => l.id === ctx.body.id)) fail(409, 'A list with this id already exists.');
    const last = Math.max(0, ...ctx.db.lists.filter((l) => l.boardId === board.id).map((l) => l.position));
    const list = { id: ctx.body.id ?? uuid(), boardId: board.id, name, position: last + 1, archived: false };
    ctx.db.lists.push(list);
    publish(ctx, board, 'list:created', { list });
    return { list, version: board.version };
  }],
  ['PATCH', '/lists/:id', (ctx) => {
    const { list, board } = findList(ctx);
    if ('name' in ctx.body) {
      const name = clean(ctx.body.name);
      if (!name || name.length > 60) fail(400, 'Give the list a name of up to 60 characters.');
      list.name = name;
    }
    if ('archived' in ctx.body) list.archived = Boolean(ctx.body.archived);
    publish(ctx, board, 'list:updated', { list });
    return { list, version: board.version };
  }],

  // Sharing a board with Viewers, as the server does (server/src/services/sharingService.js):
  // owners and admins only, Viewers of the workspace only; repeats and no-ops change nothing.
  ['GET', '/boards/:id/viewers', (ctx) => ({ viewers: viewersOf(ctx.db, managedBoard(ctx)) })],
  ...['PUT', 'DELETE'].map((method) => [method, '/boards/:id/viewers/:userId', (ctx) => {
    const board = managedBoard(ctx);
    const userId = ctx.params[1];
    const target = ctx.db.memberships.find((m) => m.userId === userId && m.workspaceId === board.workspaceId);
    board.viewerIds ??= [];
    const listed = board.viewerIds.includes(userId);
    const event = { boardId: board.id, actorId: ctx.user.id, clientMutationId: ctx.body?.clientMutationId };
    if (method === 'PUT') {
      if (!target) fail(404, MEMBER_GONE);
      if (target.role !== 'viewer') fail(400, 'Only viewers can be given access to a board. Owners, admins and members already see every board.');
      if (!listed) {
        board.viewerIds.push(userId);
        notify(ctx, userId, { type: 'role', boardId: board.id, text: `shared ${board.name} with you` });
        ctx.emit('board:shared', { ...event, board: boardView({ ...ctx, user: { id: userId }, simulated: true }, board) }, [userId]);
      }
    } else {
      if (!target && !listed) fail(404, MEMBER_GONE);
      if (listed) {
        board.viewerIds = board.viewerIds.filter((id) => id !== userId);
        if (target) notify(ctx, userId, { type: 'role', text: `removed your access to ${board.name}` });
        ctx.emit('board:unshared', event, [userId]);
      }
    }
    return { viewers: viewersOf(ctx.db, board) };
  }]),

  // Paged like the server ({ items, next }); the mock's few cards fit on one page.
  ['GET', '/cards/mine', (ctx) => {
    const boards = visibleBoards(ctx);
    const items = ctx.db.cards.filter((c) => c.assigneeIds.includes(ctx.user.id) && boards.some((b) => b.id === c.boardId)).map((c) => ({
      ...cardView(ctx.db, c),
      doneListId: ctx.db.lists.find((l) => l.boardId === c.boardId && l.stage === 'done' && !l.archived)?.id ?? null,
    }));
    return { items, next: null };
  }],
  ['POST', '/boards/:id/cards', (ctx) => {
    const board = findBoard(ctx, ctx.params[0], 'card:edit');
    const { title, listId, position } = ctx.body;
    if (!VALIDATORS.title(title)) fail(400, 'Give the card a title of up to 200 characters.');
    if (!Number.isFinite(position)) fail(400, 'The card position is not valid.');
    const list = listOn(ctx.db, board, listId);
    const card = {
      id: `TND-${ctx.db.nextCardNumber++}`, boardId: board.id, listId, position, title: clean(title), description: '', assigneeIds: [ctx.user.id],
      labels: [], priority: 'medium', startDate: null, dueDate: null, checklist: [], dependencyIds: [], version: 1, createdAt: ctx.now, updatedAt: ctx.now,
      completedAt: list.stage === 'done' ? ctx.now : null, // added straight to a "done" list
    };
    ctx.db.cards.push(card);
    addLog(ctx, card, `created ${card.id}`);
    const view = cardView(ctx.db, card);
    publish(ctx, board, 'card:created', { card: view });
    return { card: view, version: board.version };
  }],
  ['PATCH', '/cards/:id', (ctx) => {
    const { card, board } = findCard(ctx, ctx.params[0], 'card:edit');
    const changes = Object.entries(ctx.body.changes ?? {});
    const previous = {};
    for (const [key, value] of changes) {
      if (!Object.hasOwn(VALIDATORS, key) || !VALIDATORS[key](value, ctx.db, board)) fail(400, `The ${key} value is not valid.`);
    }
    // A start never after the due date, against the other date as it will be (the server's rule).
    const next = { startDate: card.startDate ?? null, dueDate: card.dueDate ?? null, ...ctx.body.changes };
    if (next.startDate && next.dueDate && next.startDate > next.dueDate) {
      fail(400, 'startDate' in ctx.body.changes ? "The start date can't be after the due date." : "The due date can't be before the start date.");
    }
    for (const [key, value] of changes) {
      previous[key] = card[key];
      card[key] = key === 'title' ? clean(value) : value;
      addLog(ctx, card, describe(previous[key], value, key));
    }
    if (previous.assigneeIds) {
      card.assigneeIds.filter((id) => !previous.assigneeIds.includes(id))
        .forEach((id) => notify(ctx, id, { type: 'assignment', cardId: card.id, boardId: board.id, text: 'assigned you' }));
    }
    card.version += 1;
    card.updatedAt = ctx.now;
    const view = cardView(ctx.db, card);
    publish(ctx, board, 'card:updated', { card: view, previous });
    return { card: view, version: board.version };
  }],
  ['PATCH', '/cards/:id/move', (ctx) => {
    const { card, board } = findCard(ctx, ctx.params[0], 'card:edit');
    const list = listOn(ctx.db, board, ctx.body.listId);
    if (!Number.isFinite(ctx.body.position)) fail(400, 'The card position is not valid.');
    ctx.rejectIfAsked();
    const from = listOn(ctx.db, board, card.listId);
    // As the server (cardService.js moveCard): entering a "done" list records when, moving between
    // done lists keeps it, leaving one clears it (reopened).
    const completedAt = list.stage === 'done' ? (from.stage === 'done' ? card.completedAt ?? null : ctx.now) : null;
    Object.assign(card, { listId: list.id, position: ctx.body.position, version: card.version + 1, updatedAt: ctx.now, completedAt });
    if (from.id !== list.id) addLog(ctx, card, moveText(card.id, from, list));
    publish(ctx, board, 'card:moved', { card: cardView(ctx.db, card), fromListId: from.id });

    const siblings = ctx.db.cards.filter((c) => c.listId === list.id).sort(byPosition);
    if (needsRebalance(siblings)) {
      siblings.forEach((c, i) => { c.position = i + 1; });
      publish(ctx, board, 'card:moved', { rebalanced: siblings.map((c) => ({ id: c.id, position: c.position })), clientMutationId: undefined });
    }
    return { card: cardView(ctx.db, card), version: board.version };
  }],
  ['DELETE', '/cards/:id', (ctx) => {
    const { card, board } = findCard(ctx, ctx.params[0], 'card:edit');
    ctx.db.cards = ctx.db.cards.filter((c) => c !== card);
    ctx.db.comments = ctx.db.comments.filter((c) => c.cardId !== card.id);
    (ctx.db.attachments ?? []).filter((a) => a.cardId === card.id).forEach((a) => forgetFile(a.id));
    ctx.db.attachments = (ctx.db.attachments ?? []).filter((a) => a.cardId !== card.id);
    addLog(ctx, card, `deleted ${card.id}`);
    publish(ctx, board, 'card:deleted', { cardId: card.id });
    return { version: board.version };
  }],
  ['GET', '/cards/:id/activity', (ctx) => {
    findCard(ctx, ctx.params[0]);
    return ctx.db.activity.filter((a) => a.cardId === ctx.params[0]).slice(0, 20);
  }],

  ['GET', '/cards/:id/comments', (ctx) => {
    findCard(ctx, ctx.params[0]);
    return ctx.db.comments.filter((c) => c.cardId === ctx.params[0]);
  }],
  ['POST', '/cards/:id/comments', (ctx) => {
    const { card, board } = findCard(ctx, ctx.params[0], 'comment:create');
    const text = clean(ctx.body.text);
    if (!text || text.length > 4000) fail(400, 'Write a comment of up to 4000 characters.');
    if (ctx.db.comments.some((c) => c.id === ctx.body.id)) fail(409, 'A comment with this id already exists.');
    const comment = { id: ctx.body.id ?? uuid(), cardId: card.id, authorId: ctx.user.id, createdAt: ctx.now, text, reply: Boolean(ctx.body.reply), edited: false, reactions: [] };
    ctx.db.comments.push(comment);
    const mentioned = mentions(ctx, card, board, text);
    card.assigneeIds.filter((id) => !mentioned.includes(id))
      .forEach((id) => notify(ctx, id, { type: 'comment', cardId: card.id, boardId: board.id, text: comment.reply ? 'replied in' : 'commented on', quote: text }));
    addLog(ctx, card, `commented on ${card.id}`);
    publish(ctx, board, 'comment:created', { comment });
    return { comment, mentioned, version: board.version };
  }],
  // Adds or removes the person's reaction; not an edit, nobody is notified (commentService.js reactToComment).
  ['PUT', '/comments/:id/reactions', (ctx) => {
    const comment = ctx.db.comments.find((c) => c.id === ctx.params[0]) ?? fail(404, 'This comment was removed.');
    const { board } = findCard(ctx, comment.cardId, 'comment:create');
    const unknown = Object.keys(ctx.body).find((k) => !['emoji', 'on', 'clientMutationId'].includes(k));
    if (unknown !== undefined) fail(400, `Unsupported field: ${unknown}.`);
    if (!REACTIONS.includes(ctx.body.emoji)) fail(400, 'Choose one of the reactions offered.');
    if (typeof ctx.body.on !== 'boolean') fail(400, 'Say whether to add or remove the reaction.');
    const { emoji, on } = ctx.body;
    const groups = new Map((comment.reactions ?? []).map((r) => [r.emoji, r.userIds.filter((id) => id !== ctx.user.id || emoji !== r.emoji)]));
    if (on) groups.set(emoji, [...(groups.get(emoji) ?? []), ctx.user.id]);
    comment.reactions = REACTIONS.filter((e) => groups.get(e)?.length).map((e) => ({ emoji: e, userIds: groups.get(e) }));
    publish(ctx, board, 'comment:updated', { comment });
    return { comment, version: board.version };
  }],
  ...['PATCH', 'DELETE'].map((method) => [method, '/comments/:id', (ctx) => {
    const comment = ctx.db.comments.find((c) => c.id === ctx.params[0]) ?? fail(404, 'This comment was removed.');
    const { card, board } = findCard(ctx, comment.cardId, 'comment:create');
    if (comment.authorId !== ctx.user.id) fail(403, 'You can only change your own comments.');
    if (method === 'DELETE') {
      ctx.db.comments = ctx.db.comments.filter((c) => c !== comment);
      publish(ctx, board, 'comment:deleted', { comment });
      return { version: board.version };
    }
    const text = clean(ctx.body.text);
    if (!text || text.length > 4000) fail(400, 'Write a comment of up to 4000 characters.');
    const mentioned = mentions(ctx, card, board, text, comment.text);
    Object.assign(comment, { text, edited: true });
    publish(ctx, board, 'comment:updated', { comment });
    return { comment, mentioned, version: board.version };
  }]),

  // Saved board views (services/boardViewService.js on the server).
  ['GET', '/boards/:id/views', (ctx) => {
    const board = findBoard(ctx, ctx.params[0]);
    const views = (ctx.db.boardViews ?? []).filter((v) => v.boardId === board.id && (v.shared || v.ownerId === ctx.user.id));
    return [...views.filter((v) => v.shared), ...views.filter((v) => !v.shared)];
  }],
  ['POST', '/boards/:id/views', (ctx) => {
    const board = findBoard(ctx, ctx.params[0]);
    ctx.db.boardViews ??= [];
    if (typeof ctx.body.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(ctx.body.id)) fail(400, 'That view id is not valid.');
    const fields = readViewFields(ctx.body, { partial: false });
    const input = { shared: false, view: 'board', filters: { users: [], priorities: [], dueThisWeek: false }, ...fields };
    if (input.shared && !mayShare(ctx)) fail(403, NO_PERMISSION);
    const existing = ctx.db.boardViews.find((v) => v.id === ctx.body.id);
    if (existing) {
      if (existing.ownerId === ctx.user.id && existing.boardId === board.id) return existing;
      fail(409, 'A saved view with this id already exists.');
    }
    viewLimits(ctx, board, { shared: input.shared });
    const view = { id: ctx.body.id, boardId: board.id, ...input, ownerId: ctx.user.id, createdAt: ctx.now };
    ctx.db.boardViews.push(view);
    return view;
  }],
  ['PATCH', '/boards/:id/views/:viewId', (ctx) => {
    const board = findBoard(ctx, ctx.params[0]);
    const view = savedView(ctx, board);
    const changes = readViewFields(ctx.body, { partial: true });
    const mine = view.ownerId === ctx.user.id;
    const unshareOnly = Object.keys(changes).length === 1 && changes.shared === false;
    if (!mine && !(['owner', 'admin'].includes(roleOf(ctx)) && unshareOnly)) fail(403, NOT_YOUR_VIEW);
    if (changes.shared && !view.shared) {
      if (!mayShare(ctx)) fail(403, NO_PERMISSION);
      viewLimits(ctx, board, { shared: true, except: view.id });
    }
    Object.assign(view, changes);
    return view;
  }],
  ['DELETE', '/boards/:id/views/:viewId', (ctx) => {
    const board = findBoard(ctx, ctx.params[0]);
    const view = savedView(ctx, board);
    if (view.ownerId !== ctx.user.id && !(view.shared && ['owner', 'admin'].includes(roleOf(ctx)))) fail(403, NOT_YOUR_VIEW);
    ctx.db.boardViews = ctx.db.boardViews.filter((v) => v !== view);
    return { id: view.id };
  }],
];
