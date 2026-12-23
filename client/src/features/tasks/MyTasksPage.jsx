import { Link } from 'react-router-dom';
import { cx, Panel, PriorityPill, ScreenState, SectionTitle, Skeleton, StateCard } from '../../components/ui/index.jsx';
import { daysUntil, isDueThisWeek, isOverdue, shortDate, todayISO } from '../../lib/dates.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { cardsApi } from '../../services/api/cards.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Page from '../shell/Page.jsx';

// Every card assigned to me on boards I may open (GET /api/cards/mine), grouped by when it is
// due. Dates are calendar days compared with today in this browser (lib/dates.js).
const byDue = (a, b) => (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') || a.id.localeCompare(b.id, undefined, { numeric: true });

function groupsOf(cards) {
  const today = todayISO();
  const open = cards.filter((c) => !c.done).sort(byDue);
  return [
    ['Overdue', open.filter(isOverdue), 'text-danger-ink'],
    ['Due today', open.filter((c) => c.dueDate === today), 'text-warn'],
    ['This week', open.filter((c) => c.dueDate > today && isDueThisWeek(c)), 'text-ink'],
    ['Later', open.filter((c) => c.dueDate && c.dueDate > today && !isDueThisWeek(c)), 'text-ink'],
    ['No due date', open.filter((c) => !c.dueDate), 'text-muted'],
    ['Done', cards.filter((c) => c.done).sort(byDue), 'text-muted'],
  ];
}

function dueText(card) {
  if (!card.dueDate) return 'No date';
  const days = daysUntil(card.dueDate);
  if (card.done) return shortDate(card.dueDate);
  if (days < 0) return `Overdue ${-days}d`;
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  return shortDate(card.dueDate);
}

export default function MyTasksPage() {
  const { workspace, role } = useWorkspaceStore();
  const { status, data, error, reload } = useResource(async () => {
    const [cards, boards] = await Promise.all([cardsApi.mine(), boardsApi.list()]);
    return { cards, boards: new Map(boards.map((b) => [b.id, b.name])) };
  }, [role]);
  const groups = data ? groupsOf(data.cards).filter(([, list]) => list.length) : [];
  const open = data ? data.cards.filter((c) => !c.done).length : 0;

  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="My Tasks" title="My Tasks" accent={data ? open : undefined} viewOnly={role === 'viewer'}>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<Skeleton className="h-80" />}>
        {data && !data.cards.length && <StateCard title="Nothing assigned to you" text="Cards you're assigned on any board will show here."><Link to="/boards" className="inline-flex min-h-11 items-center font-semibold text-link">Browse boards</Link></StateCard>}
        {groups.length > 0 && (
          <div className="flex flex-col gap-4 pb-4">
            {groups.map(([name, list, tone]) => (
              <Panel key={name} className="px-3">
                <SectionTitle className="px-2.5 pb-2">{name} <span className="font-mono text-xs text-muted">{list.length}</span></SectionTitle>
                <ul aria-label={name}>
                  {list.map((card) => (
                    <li key={card.id}>
                      <Link to={`/b/${card.boardId}/c/${card.id}`} className={cx('grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 rounded-xl px-2.5 py-1.5 hover:bg-sunken sm:grid-cols-[76px_minmax(0,1fr)_minmax(0,160px)_90px_92px]')}>
                        <span className="font-mono text-xs text-muted max-sm:hidden">{card.id}</span>
                        <span className={cx('truncate font-bold', card.done && 'line-through')}>{card.title}</span>
                        <span className="truncate text-[13px] text-muted max-sm:hidden">{data.boards.get(card.boardId) ?? ''}</span>
                        <span className="max-sm:hidden"><PriorityPill value={card.priority} /></span>
                        <span className={cx('text-right font-mono text-xs uppercase', tone)}>{dueText(card)}</span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </Panel>
            ))}
          </div>
        )}
      </ScreenState>
    </Page>
  );
}
