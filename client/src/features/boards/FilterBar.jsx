import { ChevronDown, Clock, Filter, ListChecks, Star } from 'lucide-react';
import Can from '../../components/Can.jsx';
import { Avatar, CheckBox, cx, MenuItem, Popover, PRIORITIES, PRIORITY_ORDER, Tabs } from '../../components/ui/index.jsx';
import { useAuthStore } from '../../stores/authStore.js';
import { NO_FILTERS, useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import SavedViews from './SavedViews.jsx';

const chip = 'flex h-11 shrink-0 items-center gap-1.5 rounded-full border-[1.5px] px-3.5 text-[13px] font-semibold';
const flip = (list, item) => (list.includes(item) ? list.filter((x) => x !== item) : [...list, item]);

export default function FilterBar({ tabs, view, setView, shown, total, boardId }) {
  const { filters, setFilters, selecting, setSelecting } = useBoardStore();
  const members = useWorkspaceStore((s) => s.members);
  const me = useAuthStore((s) => s.user?.id);
  const { users, priorities, dueThisWeek } = filters;
  const active = users.length || priorities.length || dueThisWeek;
  return (
    <div className="flex flex-wrap items-center gap-2.5 px-2 pb-4">
      <Tabs label="Board view" tabs={tabs} value={view} onChange={setView} />
      <div role="group" aria-label="Filter by assignee" className="flex max-w-full items-center overflow-x-auto rounded-full bg-column px-1 [scrollbar-width:none]">
        {members.map((u) => {
          const on = users.includes(u.id);
          return (
            <button key={u.id} type="button" aria-pressed={on} aria-label={`Show cards assigned to ${u.name}`} onClick={() => setFilters({ users: flip(users, u.id) })}
              className={cx('flex size-11 shrink-0 items-center justify-center rounded-full md:w-9', users.length && !on && 'opacity-45')}>
              <Avatar user={u} size={32} ring={on ? 'var(--primary)' : 'var(--canvas)'} />
            </button>
          );
        })}
      </div>
      <Popover label="Priority filter" width={210} trigger={(props) => (
        <button type="button" {...props} className={cx(chip, 'bg-surface', priorities.length ? 'border-primary' : 'border-transparent')}><Filter size={14} aria-hidden="true" />{priorities.length ? `Priority: ${priorities.map((p) => PRIORITIES[p].label).join(', ')}` : 'Priority'}<ChevronDown size={14} aria-hidden="true" /></button>
      )}>
        {PRIORITY_ORDER.map((id) => {
          const { label, icon: Icon, fg } = PRIORITIES[id];
          const on = priorities.includes(id);
          return <MenuItem key={id} role="checkbox" aria-checked={on} onClick={() => setFilters({ priorities: flip(priorities, id) })}><CheckBox checked={on} size={18} /><Icon size={14} strokeWidth={2.4} style={{ color: fg }} aria-hidden="true" />{label}</MenuItem>;
        })}
      </Popover>
      <button type="button" aria-pressed={dueThisWeek} onClick={() => setFilters({ dueThisWeek: !dueThisWeek })} className={cx(chip, dueThisWeek ? 'border-primary bg-primary-tint' : 'border-transparent bg-surface')}><Clock size={14} aria-hidden="true" />Due this week</button>
      {active ? <button type="button" onClick={() => setFilters(NO_FILTERS)} className="h-11 px-2 text-[13px] font-semibold text-link">Clear · {shown} of {total} shown</button> : null}
      <span className="flex-1" />
      {boardId && <SavedViews boardId={boardId} view={view} setView={setView} />}
      <Can action="card:edit">{view === 'board' && <button type="button" aria-pressed={selecting} onClick={() => setSelecting(!selecting)} className={cx(chip, selecting ? 'border-primary bg-primary-tint' : 'border-transparent bg-surface')}><ListChecks size={14} aria-hidden="true" />{selecting ? 'Done selecting' : 'Select'}</button>}</Can>
      <button type="button" onClick={() => setFilters({ users: [me], priorities: ['urgent', 'high', 'medium'], dueThisWeek: true })} className={cx(chip, 'border-dashed border-strong text-text2')}><Star size={14} aria-hidden="true" />My urgent work</button>
    </div>
  );
}
