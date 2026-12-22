import { AlertTriangle } from 'lucide-react';
import { Avatar, cx, Panel } from '../../components/ui/index.jsx';
import { isDueThisWeek, isOverdue } from '../../lib/dates.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

// Workload: who has how much open work on this board, and what is late, so owners can spot
// someone overloaded before it shows. Counts the cards on screen, so the board's filters apply.
// A card with two assignees counts for each of them. Home has the person's own counts and each
// board's progress; this is the per-person split inside one board.

const HEAVY_MIN = 5; // open cards before anyone is called "heavy"
const HEAVY_FACTOR = 1.5; // times the board's average per assigned person

function tally(cards, stageOf) {
  const blank = () => ({ open: 0, active: 0, overdue: 0, soon: 0, done: 0 });
  const rows = new Map();
  const add = (key, card) => {
    const row = rows.get(key) ?? rows.set(key, blank()).get(key);
    if (card.done) { row.done += 1; return; }
    row.open += 1;
    if (['progress', 'review'].includes(stageOf(card))) row.active += 1;
    if (isOverdue(card)) row.overdue += 1;
    else if (isDueThisWeek(card)) row.soon += 1;
  };
  cards.forEach((card) => (card.assigneeIds.length ? card.assigneeIds.forEach((id) => add(id, card)) : add(null, card)));
  return rows;
}

function Stat({ value, label, tone }) {
  return <div className={cx('flex min-w-28 flex-1 flex-col gap-0.5 rounded-panel p-4', tone)}><span className="display text-[44px] leading-none">{value}</span><span className="text-[13px] font-bold">{label}</span></div>;
}

export default function WorkloadView({ cards, lists, filtered, onShow }) {
  const members = useWorkspaceStore((s) => s.members);
  const stages = new Map(lists.map((l) => [l.id, l.stage]));
  const rows = tally(cards, (card) => stages.get(card.listId));
  const open = cards.filter((c) => !c.done);
  const unassigned = rows.get(null);
  const people = [...rows.entries()].filter(([id]) => id !== null)
    .map(([id, counts]) => ({ id, user: members.find((m) => m.id === id) ?? { id, name: 'Former member', firstName: 'Former member', initials: '?', color: 'var(--line)' }, ...counts }))
    .sort((a, b) => b.open - a.open || b.overdue - a.overdue || a.user.name.localeCompare(b.user.name));
  const assigned = people.filter((p) => p.open);
  const average = assigned.length ? assigned.reduce((n, p) => n + p.open, 0) / assigned.length : 0;
  const most = Math.max(1, ...people.map((p) => p.open), unassigned?.open ?? 0);
  const heavy = (p) => p.open >= HEAVY_MIN && p.open > average * HEAVY_FACTOR;
  const num = 'px-3 text-right font-mono tabular-nums';

  return (
    <div className="flex flex-col gap-4 pb-4" data-testid="workload">
      <div className="flex flex-wrap gap-2.5">
        <Stat value={open.length} label="Open cards" tone="bg-surface" />
        <Stat value={open.filter(isOverdue).length} label="Overdue" tone="bg-danger-tint text-danger-ink" />
        <Stat value={open.filter((c) => !isOverdue(c) && isDueThisWeek(c)).length} label="Due this week" tone="bg-accent-tint text-warn" />
        <Stat value={unassigned?.open ?? 0} label="Unassigned" tone="bg-primary-tint text-primary-ink" />
      </div>
      <Panel className="overflow-x-auto p-3">
        {!cards.length ? <p className="p-3 text-muted">{filtered ? 'No cards match the filters.' : 'No cards on this board yet.'}</p> : (
          <table className="w-full min-w-[640px] border-separate border-spacing-y-1 text-[13px]">
            <caption className="px-3 pb-2 text-left text-muted">
              Open work per person{filtered ? ', counting only the cards the filters show' : ''}. A card with several assignees counts for each.
            </caption>
            <thead className="font-mono text-[11px] text-muted uppercase">
              <tr>
                <th scope="col" className="px-3 text-left font-medium">Person</th>
                <th scope="col" className="px-3 text-left font-medium">Load</th>
                <th scope="col" className={cx(num, 'font-medium')}>Open</th>
                <th scope="col" className={cx(num, 'font-medium')}>In progress</th>
                <th scope="col" className={cx(num, 'font-medium')}>Overdue</th>
                <th scope="col" className={cx(num, 'font-medium')}>Due this week</th>
                <th scope="col" className={cx(num, 'font-medium')}>Done</th>
                <th scope="col"><span className="sr-only">Show</span></th>
              </tr>
            </thead>
            <tbody>
              {[...people, ...(unassigned ? [{ id: null, user: null, ...unassigned }] : [])].map((p) => (
                <tr key={p.id ?? 'unassigned'} data-person={p.id ?? 'unassigned'} className={cx(p.overdue > 0 && 'bg-overdue')}>
                  <th scope="row" className="rounded-l-xl px-3 py-1.5 text-left font-semibold">
                    <span className="flex items-center gap-2">
                      {p.user ? <Avatar user={p.user} size={28} /> : <span aria-hidden="true" className="size-7 rounded-full border-[1.5px] border-dashed border-strong" />}
                      <span className="truncate">{p.user ? p.user.name : 'Unassigned'}</span>
                      {p.user && heavy(p) && <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-tint px-2 py-0.5 text-[11px] font-bold text-warn"><AlertTriangle size={12} aria-hidden="true" />Heavy load</span>}
                    </span>
                  </th>
                  <td className="w-[28%] px-3" aria-hidden="true">
                    <span className="flex h-2.5 overflow-hidden rounded-full bg-sunken">
                      <span className="rounded-full bg-primary" style={{ width: `${(p.open / most) * 100}%` }} />
                    </span>
                  </td>
                  <td className={cx(num, 'font-bold')}>{p.open}</td>
                  <td className={num}>{p.active}</td>
                  <td className={cx(num, p.overdue > 0 && 'font-bold text-danger-ink')}>{p.overdue}</td>
                  <td className={num}>{p.soon}</td>
                  <td className={cx(num, 'text-muted')}>{p.done}</td>
                  <td className="rounded-r-xl px-1 text-right">
                    {p.user && members.some((m) => m.id === p.id) && (
                      <button type="button" onClick={() => onShow(p.id)} className="inline-flex min-h-11 items-center rounded-full px-3 font-semibold whitespace-nowrap text-link hover:bg-sunken">
                        Show cards<span className="sr-only"> for {p.user.name}</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>
    </div>
  );
}
