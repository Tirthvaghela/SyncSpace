import { BarChart3, Calendar, GanttChart, Kanban, Share2, Sparkles, Table, UserPlus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, Navigate, useMatch, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import Can from '../../components/Can.jsx';
import { Button, PreviewBadge, StateCard } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { daysUntil, isDueThisWeek, shortDate } from '../../lib/dates.js';
import { readBoardView, saveBoardView } from '../../lib/boardView.js';
import { rememberBoard } from '../../lib/lastBoard.js';
import { useAuthStore } from '../../stores/authStore.js';
import { setPlace } from '../../services/realtime/presence.js';
import { matches, NO_FILTERS, useBoardStore } from '../../stores/boardStore.js';
import { toast, useUiStore } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import CardPane from '../cards/CardPane.jsx';
import Page from '../shell/Page.jsx';
import ForbiddenPage from '../system/ForbiddenPage.jsx';
import { boardsApi } from '../../services/api/boards.js';
import BoardCanvas from './BoardCanvas.jsx';
import BulkBar from './BulkBar.jsx';
import CalendarView from './CalendarView.jsx';
import TimelineView from './TimelineView.jsx';
import WorkloadView from './WorkloadView.jsx';
import FilterBar from './FilterBar.jsx';
import InviteDialog from './InviteDialog.jsx';
import ShareDialog from './ShareDialog.jsx';
import TableView from './TableView.jsx';

const TABS = [
  { id: 'board', label: 'Board', icon: Kanban }, { id: 'table', label: 'Table', icon: Table },
  { id: 'calendar', label: 'Calendar', icon: Calendar }, { id: 'timeline', label: 'Timeline', icon: GanttChart },
  { id: 'workload', label: 'Workload', icon: BarChart3 },
];

function BoardSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading board" className="flex gap-4 overflow-hidden">
      {[[96, 72, 96], [72, 96], [96, 96, 72], [72]].map((rows, i) => (
        <div key={i} className="flex w-[300px] shrink-0 animate-shimmer flex-col gap-2.5 rounded-panel bg-column px-3 py-4"><div className="mb-1.5 h-[18px] w-[110px] rounded-md bg-line" />{rows.map((h, j) => <div key={j} className="rounded-[14px] bg-surface" style={{ height: h }} />)}</div>
      ))}
    </div>
  );
}

export default function BoardPage() {
  const { boardId } = useParams();
  const cardId = useMatch('/b/:boardId/c/:cardId')?.params.cardId ?? null;
  const [params, setParams] = useSearchParams();
  // Stable, so BoardCanvas's effect runs once per ?add= rather than on every render.
  const clearAdd = useCallback(() => setParams((p) => {
    const next = new URLSearchParams(p);
    next.delete('add');
    return next;
  }, { replace: true }), [setParams]);
  const userId = useAuthStore((s) => s.user?.id);
  const isView = (id) => TABS.some((t) => t.id === id);
  // A link's ?view= wins; otherwise the view this person last used on this board, read once on
  // opening it: Back to that first entry (no ?view=) then shows the view it opened with.
  const asked = isView(params.get('view')) ? params.get('view') : null;
  const remembered = useMemo(() => readBoardView(userId, boardId), [userId, boardId]);
  const view = asked ?? (isView(remembered.view) ? remembered.view : 'board');
  const navigate = useNavigate();
  const { loadState, error, board, lists, cards, filters, open, selecting } = useBoardStore();
  const role = useWorkspaceStore((s) => s.role);
  const reachable = useUiStore((s) => s.serverReachable); // see ScreenState
  const canEdit = useCan('card:edit');
  const [inviting, setInviting] = useState(false);
  const [sharing, setSharing] = useState(false);

  useEffect(() => {
    open(boardId);
    return () => useBoardStore.getState().leave(boardId);
  }, [boardId, role, open]);
  // After open() above: put back this board's remembered filters, then remember every change.
  useEffect(() => {
    if (!userId) return undefined;
    const saved = readBoardView(userId, boardId).filters;
    const { members } = useWorkspaceStore.getState();
    // Drop people who are no longer in the workspace, so a filter can't hide every card unseen.
    if (saved) useBoardStore.setState({ filters: { ...NO_FILTERS, ...saved, users: members.length ? saved.users.filter((id) => members.some((m) => m.id === id)) : saved.users } });
    return useBoardStore.subscribe((s, prev) => {
      if (s.filters !== prev.filters && s.activeId === boardId) saveBoardView(userId, boardId, { filters: s.filters });
    });
  }, [boardId, userId]);
  useEffect(() => {
    if (asked) saveBoardView(userId, boardId, { view: asked });
  }, [asked, userId, boardId]);
  useEffect(() => {
    useBoardStore.setState({ openCardId: cardId });
    return () => useBoardStore.setState({ openCardId: null });
  }, [cardId]);
  useEffect(() => {
    if (board) setPlace({ boardId: board.id, cardId, location: cardId ? `Viewing ${cardId}` : `On ${board.name}` });
  }, [board?.id, board?.name, cardId]);
  useEffect(() => {
    if (loadState === 'ready' && board?.id === boardId) rememberBoard(userId, boardId);
  }, [loadState, board?.id, boardId, userId]);

  const shownLists = useMemo(() => lists.filter((l) => !l.archived), [lists]);
  const visible = useMemo(() => {
    const ids = new Set(shownLists.map((l) => l.id));
    return Object.values(cards).filter((c) => ids.has(c.listId) && matches(c, filters, isDueThisWeek));
  }, [cards, filters, shownLists]);

  if (loadState === 'forbidden') return <ForbiddenPage page="This board" title="You can't open this board" />;
  // Unshared while open (board:unshared): back to the boards this person may still open.
  if (loadState === 'revoked') return <Navigate to="/boards" replace />;
  const ready = loadState === 'ready' && board;
  const [first, rest] = (board?.name ?? 'Board').split(' · ');
  const total = Object.values(cards).length;
  const done = Object.values(cards).filter((c) => c.done).length;
  const left = board?.endDate ? daysUntil(board.endDate) : null;
  const eyebrow = board?.startDate ? `Board · ${shortDate(board.startDate)} – ${shortDate(board.endDate)} · ${left >= 0 ? `${left} days left` : 'ended'}` : 'Board';
  // A new history entry per view, so Back and Forward step between the board's views.
  const setView = (next) => { if (next !== view) setParams((p) => { p.set('view', next); p.delete('add'); return p; }); };
  const search = view !== 'board' || asked ? `?view=${view}` : '';
  const openCard = (id) => navigate(`/b/${boardId}/c/${id}${search}`);
  const closeCard = () => {
    navigate(`/b/${boardId}${search}`);
    // Return focus to the card that was open.
    requestAnimationFrame(() => document.querySelector(`[data-card-id="${cardId}"]`)?.focus());
  };
  const applyTemplate = async () => {
    try {
      await boardsApi.applyTemplate(boardId, { template: 'sprint' });
      await useBoardStore.getState().refetch();
    } catch (err) {
      toast({ err: true, text: err.message });
    }
  };

  // The Timeline keeps the design reference's own heading ("Sprint 4 / Timeline", TIMELINE), without
  // the board's title, progress and actions, but with the same view tabs and filters as every other
  // view, so Board, Table, Calendar and Timeline are always switched in one place.
  const timeline = view === 'timeline';
  const filterBar = <FilterBar tabs={TABS} view={view} setView={setView} shown={visible.length} total={total} boardId={board?.id} />;
  const header = timeline
    ? { crumb: <Link to={`/b/${encodeURIComponent(boardId)}`} className="hover:text-ink">{first}</Link>, page: 'Timeline' }
    : { crumb: 'Boards', page: board?.name ?? 'Board', title: first, accent: rest, eyebrow: <><span aria-hidden="true" className="size-2 rounded-full bg-primary" />{eyebrow}</> };

  return (
    <Page {...header} viewOnly={!canEdit} fixed
      actions={ready && !timeline && (
        <div className="flex flex-wrap items-end gap-3">
          <div className="mr-2 flex flex-col gap-1.5 sm:items-end"><span className="display text-[40px]">{done} of {total} done</span><div aria-hidden="true" className="h-2 w-[140px] overflow-hidden rounded-full bg-surface"><div className="h-full rounded-full bg-primary" style={{ width: `${total ? (done / total) * 100 : 0}%` }} /></div></div>
          <Button variant="surface" disabled title="Board summaries arrive in a later build step"><Sparkles size={16} className="text-primary" aria-hidden="true" />Summarize<PreviewBadge /></Button>
          <Can action="board:share"><Button variant="surface" onClick={() => setSharing(true)}><Share2 size={16} aria-hidden="true" />Share</Button></Can>
          <Can action="workspace:invite"><Button onClick={() => setInviting(true)}><UserPlus size={16} aria-hidden="true" />Invite</Button></Can>
        </div>
      )}>
      {loadState === 'loading' && <BoardSkeleton />}
      {loadState === 'missing' && <StateCard title="Board not found" text={error}><Button onClick={() => navigate('/boards')}>Go to Boards</Button></StateCard>}
      {loadState === 'error' && (reachable
        ? <StateCard role="alert" title="Something went wrong" text={error}><Button onClick={() => open(boardId)}>Try again</Button></StateCard>
        : <StateCard role="alert" title="You're offline" text="This board hasn't been loaded yet. It will open when you reconnect."><Button onClick={() => open(boardId)}>Try again</Button></StateCard>)}
      {ready && (
        <>
          {/* The view tabs and filters, in one place on every view; the Timeline puts them under its heading. */}
          {!timeline && filterBar}
          <div className="relative flex min-h-[420px] flex-1 gap-4">
            <div className="relative min-w-0 flex-1">
              {view === 'board' && <BoardCanvas lists={shownLists} visible={visible} onOpen={openCard} addTo={params.get('add')} clearAdd={clearAdd} />}
              {view === 'table' && <TableView cards={visible} lists={shownLists} onOpen={openCard} />}
              {view === 'calendar' && <CalendarView cards={visible} onOpen={openCard} />}
              {view === 'workload' && (
                <WorkloadView cards={visible} lists={shownLists} filtered={filters.users.length > 0 || filters.priorities.length > 0 || filters.dueThisWeek}
                  onShow={(id) => { useBoardStore.getState().setFilters({ users: [id] }); setView('table'); }} />
              )}
              {timeline && <TimelineView cards={visible} lists={shownLists} total={total} onOpen={openCard} toolbar={filterBar} />}
              {view === 'board' && total === 0 && (
                <div className="pointer-events-none absolute inset-x-0 top-[90px]"><div className="pointer-events-auto mx-auto w-fit">
                  <StateCard title="Nothing here yet" text={canEdit ? "Add the first card to a list, or start from the sprint template and trim what you don't need." : 'No cards have been added to this board.'}>
                    {canEdit && <><Button onClick={() => setParams({ add: (shownLists[0] ?? {}).id ?? '' }, { replace: true })} disabled={!shownLists.length}>Add a card</Button><Button variant="soft" onClick={applyTemplate}>Use sprint template</Button></>}
                  </StateCard>
                </div></div>
              )}
            </div>
            {cardId && <CardPane key={cardId} cardId={cardId} onClose={closeCard} />}
          </div>
          {selecting && <BulkBar visible={visible} lists={shownLists} />}
        </>
      )}
      {inviting && <InviteDialog onClose={() => setInviting(false)} />}
      {sharing && <ShareDialog boardId={boardId} onClose={() => setSharing(false)} />}
    </Page>
  );
}
