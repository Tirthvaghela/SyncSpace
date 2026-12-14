import { Link, useNavigate } from 'react-router-dom';
import { Avatar, CheckBox, cx, Panel, PriorityPill, ScreenState, SectionTitle, Skeleton } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { daysUntil, isDueThisWeek, isOverdue, longToday, shortDate, timeLabel } from '../../lib/dates.js';
import { newMutationId } from '../../lib/ids.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { cardsApi } from '../../services/api/cards.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useAuthStore } from '../../stores/authStore.js';
import { unreadCount, useNotificationStore } from '../../stores/notificationStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Page from '../shell/Page.jsx';
import { usePeople } from '../shell/TopBar.jsx';
import GettingStarted from './GettingStarted.jsx';

// Larger than any real position, so the card lands last in Done.
const lastPosition = () => Date.now() / 1e6;
const byDue = (a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999');
const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Morning' : h < 18 ? 'Afternoon' : 'Evening'; };

function dueLabel(card) {
  if (!card.dueDate) return ['No date', 'text-muted'];
  const days = daysUntil(card.dueDate);
  if (days < 0) return [`Overdue ${-days}d`, 'text-danger-ink'];
  if (days <= 1) return [days ? 'Tomorrow' : 'Today', 'text-warn'];
  return [shortDate(card.dueDate), 'text-muted'];
}

function Counter({ value, label, className }) {
  return <div className={cx('flex min-w-28 flex-1 flex-col gap-1 rounded-panel p-4', className)}><span className="display text-[52px]">{value}</span><span className="font-bold">{label}</span></div>;
}

export default function HomePage() {
  const { user } = useAuthStore();
  const { members, workspace, role } = useWorkspaceStore();
  const unread = useNotificationStore(unreadCount);
  const people = usePeople();
  const canEdit = useCan('card:edit');
  const navigate = useNavigate();
  const { status, data, error, reload, setData } = useResource(async () => {
    const [cards, boards, activity] = await Promise.all([cardsApi.mine(), boardsApi.list(), workspacesApi.activity()]);
    return { cards, boards, activity };
  }, [role]);

  const open = (data?.cards ?? []).filter((c) => !c.done).sort(byDue);
  const count = (n) => (data ? n : '–');

  const complete = async (card) => {
    const { listId, position } = card;
    const mark = (done) => setData((d) => ({ ...d, cards: d.cards.map((c) => (c.id === card.id ? { ...c, done } : c)) }));
    const send = (to) => cardsApi.move(card.id, { ...to, clientMutationId: newMutationId() });
    mark(true);
    try {
      await send({ listId: card.doneListId, position: lastPosition() });
      reload();
      toast({
        text: `Completed ${card.id}`, action: 'Undo',
        run: () => send({ listId, position }).then(reload, (err) => toast({ err: true, text: err.message })),
      });
    } catch (err) {
      mark(false);
      toast({ err: true, text: `Couldn't complete ${card.id}. ${err.message}` }, 7000);
    }
  };

  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="Home" eyebrow={longToday()} title={`${greeting()},`} accent={user.firstName} viewOnly={role === 'viewer'}
      actions={(
        <div className="flex w-full gap-2.5 sm:w-auto">
          <Counter value={count(open.filter(isOverdue).length)} label="Overdue" className="bg-danger-tint text-danger-ink" />
          <Counter value={count(open.filter((c) => !isOverdue(c) && isDueThisWeek(c)).length)} label="Due this week" className="bg-accent-tint text-warn" />
          <Counter value={unread} label="Unread" className="bg-primary-tint text-primary-ink" />
        </div>
      )}>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<div className="grid gap-4 lg:grid-cols-[1.6fr_1fr]"><Skeleton className="h-80" /><Skeleton className="h-80" /></div>}>
        {data && (
          <div className="grid gap-4 pb-4 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
            <div className="flex min-w-0 flex-col gap-4">
              <GettingStarted boards={data.boards} />
              <Panel className="px-3">
                <div className="flex items-baseline justify-between gap-3 px-2.5 pb-2.5">
                  <SectionTitle>My next up</SectionTitle>
                  <Link to="/tasks" className="shrink-0 rounded-md font-semibold text-link">All my tasks</Link>
                </div>
                {!open.length && <p className="px-2.5 pb-2 text-muted">Nothing assigned to you. Cards you're assigned will show here.</p>}
                <ul>
                  {open.slice(0, 6).map((card) => {
                    const [label, tone] = dueLabel(card);
                    return (
                      <li key={card.id} className={cx('flex min-h-[52px] items-center gap-1 rounded-2xl', isOverdue(card) && 'bg-overdue')}>
                        <button type="button" role="checkbox" aria-checked="false" aria-label={`Complete ${card.id}`} disabled={!canEdit || !card.doneListId} onClick={() => complete(card)} className="flex size-11 shrink-0 items-center justify-center disabled:opacity-50"><CheckBox /></button>
                        <button type="button" onClick={() => navigate(`/b/${card.boardId}/c/${card.id}`)} className="grid min-h-11 min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-xl px-1 py-1 text-left hover:bg-sunken sm:grid-cols-[70px_minmax(0,1fr)_90px_100px]">
                          <span className="font-mono text-xs text-muted max-sm:hidden">{card.id}</span><span className="truncate font-bold">{card.title}</span><span className="max-sm:hidden"><PriorityPill value={card.priority} /></span><span className={cx('font-mono text-xs uppercase', tone)}>{label}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </Panel>
              <Panel className="flex flex-col gap-2">
                <SectionTitle>Boards</SectionTitle>
                {!data.boards.length && <p className="text-muted">No boards yet. <Link to="/boards" className="font-semibold text-link">Go to Boards</Link></p>}
                {data.boards.map(({ id, name, counts }) => {
                  const pct = (n) => `${counts.total ? (n / counts.total) * 100 : 0}%`;
                  return (
                    <Link key={id} to={`/b/${id}`} className="grid min-h-11 grid-cols-[minmax(0,1fr)_60px] items-center gap-x-4 gap-y-1 rounded-xl hover:bg-sunken sm:grid-cols-[200px_minmax(0,1fr)_60px]">
                      <span className="flex min-w-0 items-center gap-2"><span className="truncate font-bold">{name}</span>{counts.overdue > 0 && <span className="shrink-0 rounded-full bg-danger-tint px-2 text-[11px] leading-5 font-bold text-danger-ink">{counts.overdue} overdue</span>}</span>
                      <span aria-hidden="true" className="flex h-3 gap-[3px] overflow-hidden rounded-full bg-sunken max-sm:order-last max-sm:col-span-2"><span className="rounded-full bg-primary" style={{ width: pct(counts.done) }} /><span className="rounded-full bg-progress2" style={{ width: pct(counts.review) }} /><span className="rounded-full bg-progress3" style={{ width: pct(counts.progress) }} /></span>
                      <span className="text-right font-mono text-xs text-muted"><span className="sr-only">Done </span>{counts.done}/{counts.total}</span>
                    </Link>
                  );
                })}
                <div aria-hidden="true" className="flex gap-4 font-mono text-[11px] text-muted">{[['bg-primary', 'DONE'], ['bg-progress2', 'REVIEW'], ['bg-progress3', 'IN PROGRESS']].map(([bg, t]) => <span key={t} className="flex items-center gap-1.5"><span className={cx('size-2.5 rounded-[3px]', bg)} />{t}</span>)}</div>
              </Panel>
            </div>
            <div className="flex min-w-0 flex-col gap-4">
              <Panel dark className="flex flex-col gap-3">
                <div className="flex items-center gap-2.5"><span className="size-2 animate-live rounded-full bg-accent" /><SectionTitle>Online now</SectionTitle></div>
                {!people.length && <p className="text-panel-muted">Nobody else is online.</p>}
                {people.map(({ user: person, location }) => <div key={person.id} className="flex items-center gap-3"><Avatar user={person} size={36} /><div className="min-w-0"><div className="font-bold">{person.name}</div><div className="truncate text-[12.5px] text-panel-muted">{location}</div></div></div>)}
              </Panel>
              <Panel className="flex flex-col gap-3">
                <SectionTitle>Activity</SectionTitle>
                {!data.activity.length && <p className="text-muted">Nothing has happened yet.</p>}
                {data.activity.slice(0, 8).map((a) => {
                  const who = members.find((m) => m.id === a.userId);
                  return <div key={a.id} className="flex gap-2.5 text-[13.5px] text-text2"><span aria-hidden="true" className="mt-1 size-2.5 shrink-0 rounded-full" style={{ background: who?.color }} /><span><b className="text-ink">{who?.firstName ?? 'Someone'}</b> {a.text} <span className="font-mono text-[11px] text-muted uppercase">{timeLabel(a.createdAt)}</span></span></div>;
                })}
              </Panel>
            </div>
          </div>
        )}
      </ScreenState>
    </Page>
  );
}
