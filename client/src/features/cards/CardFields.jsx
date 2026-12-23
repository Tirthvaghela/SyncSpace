import { Calendar, Check, X } from 'lucide-react';
import { useState } from 'react';
import { Avatar, Button, CheckBox, cx, inputClass, MenuItem, Popover, PRIORITIES, PRIORITY_ORDER, PriorityPill } from '../../components/ui/index.jsx';
import { isOverdue, longDate } from '../../lib/dates.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

const box = 'flex min-h-[82px] w-full flex-col items-start gap-2 rounded-[18px] bg-sunken px-3.5 py-3 text-left';

// A tile that opens its editor, or plain text for people who can only view.
function Tile({ label, value, canEdit, width, children }) {
  const body = <><span className="eyebrow text-[10.5px]">{label}</span><span className="flex min-h-7 flex-wrap items-center gap-1.5">{value}</span></>;
  if (!canEdit) return <div className={box}>{body}</div>;
  return (
    <div className="grid [&>span]:w-full">
      <Popover label={`Edit ${label.toLowerCase()}`} width={width} trigger={(props) => <button type="button" {...props} className={cx(box, 'hover:bg-line')}>{body}</button>}>{children}</Popover>
    </div>
  );
}

function LabelEditor({ labels, onChange }) {
  const [text, setText] = useState('');
  const label = text.trim().toLowerCase().replace(/^#/, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  const add = (e) => {
    e.preventDefault();
    if (label && !labels.includes(label) && labels.length < 10) onChange([...labels, label]);
    setText('');
  };
  return (
    <div className="flex flex-col gap-2 p-1">
      {labels.map((l) => <span key={l} className="flex items-center font-mono text-[13px]"><span className="flex-1">#{l}</span><button type="button" aria-label={`Remove label ${l}`} onClick={() => onChange(labels.filter((x) => x !== l))} className="flex size-11 items-center justify-center rounded-full hover:bg-sunken"><X size={14} /></button></span>)}
      <form onSubmit={add} className="flex gap-1.5"><input data-autofocus aria-label="New label" placeholder="New label" value={text} onChange={(e) => setText(e.target.value)} className={inputClass} /><Button type="submit" disabled={!label}>Add</Button></form>
    </div>
  );
}

export default function CardFields({ card, canEdit }) {
  const members = useWorkspaceStore((s) => s.members);
  const update = (changes) => useBoardStore.getState().updateCard(card.id, changes);
  const people = members.filter((m) => card.assigneeIds.includes(m.id));
  const overdue = isOverdue(card);
  const none = (text) => <span className="text-[13px] text-muted">{text}</span>;
  return (
    <div className="grid grid-cols-2 gap-2">
      <Tile label="Assignees" canEdit={canEdit} width={280} value={people.length ? people.map((u) => <Avatar key={u.id} user={u} size={28} />) : none('Nobody yet')}>
        {() => members.map((u) => {
          const on = card.assigneeIds.includes(u.id);
          return <MenuItem key={u.id} role="checkbox" aria-checked={on} onClick={() => update({ assigneeIds: on ? card.assigneeIds.filter((id) => id !== u.id) : [...card.assigneeIds, u.id] })}><Avatar user={u} size={24} /><span className="flex-1">{u.name}</span><CheckBox checked={on} size={18} /></MenuItem>;
        })}
      </Tile>
      <Tile label="Priority" canEdit={canEdit} width={200} value={<PriorityPill value={card.priority} large />}>
        {(close) => PRIORITY_ORDER.map((p) => <MenuItem key={p} icon={PRIORITIES[p].icon} aria-pressed={card.priority === p} onClick={() => { if (p !== card.priority) update({ priority: p }); close(); }}><span className="flex-1">{PRIORITIES[p].label}</span>{card.priority === p && <Check size={15} aria-hidden="true" />}</MenuItem>)}
      </Tile>
      {/* The start may not be after the due date: the inputs say so, and the server refuses it. */}
      <Tile label="Start" canEdit={canEdit} width={240} value={card.startDate ? <span className="flex items-center gap-1.5 font-mono text-[13px] font-semibold"><Calendar size={14} aria-hidden="true" />{longDate(card.startDate)}</span> : none('No start date')}>
        {(close) => (
          <div className="flex flex-col gap-2 p-1">
            <input type="date" data-autofocus aria-label="Start date" defaultValue={card.startDate ?? ''} max={card.dueDate ?? undefined} onChange={(e) => { if (e.target.value && e.target.value !== card.startDate) update({ startDate: e.target.value }); }} className={inputClass} />
            <Button variant="soft" disabled={!card.startDate} onClick={() => { update({ startDate: null }); close(); }}>Clear start date</Button>
          </div>
        )}
      </Tile>
      <Tile label="Due" canEdit={canEdit} width={240} value={<span className={cx('flex items-center gap-1.5 font-mono text-[13px] font-semibold', overdue && 'text-danger-ink')}><Calendar size={14} aria-hidden="true" />{overdue && 'Overdue · '}{longDate(card.dueDate)}</span>}>
        {(close) => (
          <div className="flex flex-col gap-2 p-1">
            <input type="date" data-autofocus aria-label="Due date" defaultValue={card.dueDate ?? ''} min={card.startDate ?? undefined} onChange={(e) => { if (e.target.value && e.target.value !== card.dueDate) update({ dueDate: e.target.value }); }} className={inputClass} />
            <Button variant="soft" disabled={!card.dueDate} onClick={() => { update({ dueDate: null }); close(); }}>Clear due date</Button>
          </div>
        )}
      </Tile>
      <div className="col-span-2 grid">
        <Tile label="Labels" canEdit={canEdit} width={260} value={card.labels.length ? card.labels.map((l) => <span key={l} className="font-mono text-xs text-text2">#{l}</span>) : none('None yet')}>
          {() => <LabelEditor labels={card.labels} onChange={(labels) => update({ labels })} />}
        </Tile>
      </div>
    </div>
  );
}
