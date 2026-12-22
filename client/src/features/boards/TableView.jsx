import { AvatarStack, cx, PriorityPill } from '../../components/ui/index.jsx';
import { isOverdue, shortDate } from '../../lib/dates.js';
import { byPosition } from '../../lib/fractional.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

export default function TableView({ cards, lists, onOpen }) {
  const members = useWorkspaceStore((s) => s.members);
  const order = Object.fromEntries(lists.map((l, i) => [l.id, i]));
  const rows = [...cards].sort((a, b) => order[a.listId] - order[b.listId] || byPosition(a, b));
  if (!rows.length) return <p className="rounded-panel bg-surface p-8 text-center text-muted">No cards to show.</p>;
  return (
    <div tabIndex={0} role="region" aria-label="Cards table" className="absolute inset-0 overflow-auto rounded-panel bg-surface p-2">
      <table className="w-full min-w-[640px] border-separate border-spacing-0 text-left">
        <thead><tr className="eyebrow text-[11px]">{['ID', 'Title', 'Status', 'Priority', 'Due', 'People'].map((h) => <th key={h} scope="col" className="p-2.5 font-medium">{h}</th>)}</tr></thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c.id} onClick={() => onOpen(c.id)} className="cursor-pointer hover:bg-sunken">
              <td className="px-2.5 font-mono text-xs whitespace-nowrap text-muted">{c.pending ? '…' : c.id}</td>
              <td className="px-2.5"><button type="button" data-card-id={c.id} onClick={(e) => { e.stopPropagation(); onOpen(c.id); }} className="min-h-12 text-left font-semibold">{c.title}</button></td>
              <td className="px-2.5 whitespace-nowrap text-text2">{lists[order[c.listId]].name}</td>
              <td className="px-2.5"><PriorityPill value={c.priority} /></td>
              <td className={cx('px-2.5 font-mono text-xs whitespace-nowrap', isOverdue(c) ? 'text-danger-ink' : 'text-muted')}>{c.dueDate ? `${isOverdue(c) ? 'Overdue · ' : ''}${shortDate(c.dueDate)}` : '—'}</td>
              <td className="px-2.5"><AvatarStack users={members.filter((m) => c.assigneeIds.includes(m.id))} size={24} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
