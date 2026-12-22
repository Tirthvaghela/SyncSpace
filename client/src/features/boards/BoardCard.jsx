import { useDraggable } from '@dnd-kit/core';
import { AlertTriangle, CheckSquare, Clock, MessageSquare } from 'lucide-react';
import { memo } from 'react';
import { AvatarStack, CheckBox, cx, PRIORITIES, PriorityPill } from '../../components/ui/index.jsx';
import { announce } from '../../lib/announce.js';
import { useCan } from '../../lib/can.js';
import { daysUntil, isOverdue, shortDate } from '../../lib/dates.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { usePresenceStore } from '../../stores/presenceStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

export function CardBody({ card, moving }) {
  const members = useWorkspaceStore((s) => s.members);
  const status = useBoardStore((s) => s.status[card.id]);
  const overdue = isOverdue(card);
  const soon = card.dueDate && !card.done && !overdue && daysUntil(card.dueDate) <= 2;
  const ticked = card.checklist.filter((i) => i.done).length;
  return (
    <span className="flex flex-col gap-[7px]">
      <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-muted">
        <span className="shrink-0">{card.pending ? 'New' : card.id}</span><span className="min-w-0 flex-1 truncate">{card.labels.map((l) => `#${l}`).join(' ')}</span>
        <AvatarStack users={members.filter((m) => card.assigneeIds.includes(m.id))} />
      </span>
      <span className={cx('leading-[1.35] font-semibold break-words', card.done && 'text-muted')}>{card.title}</span>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] whitespace-nowrap text-muted">
        <PriorityPill value={card.priority} />
        {card.dueDate && <span className={cx('flex items-center gap-1', overdue ? 'text-danger-ink' : soon && 'text-warn')}>{overdue ? <AlertTriangle size={12} aria-hidden="true" /> : <Clock size={12} aria-hidden="true" />}{overdue && 'Overdue · '}{shortDate(card.dueDate)}</span>}
        <span className="flex-1" />
        {card.checklist.length > 0 && <span className={cx('flex items-center gap-[3px]', ticked === card.checklist.length && 'text-link')}><CheckSquare size={12} aria-label="Checklist" />{ticked}/{card.checklist.length}</span>}
        {card.commentCount > 0 && <span className="flex items-center gap-[3px]"><MessageSquare size={12} aria-label="Comments" />{card.commentCount}</span>}
      </span>
      {status && <span className={cx('flex items-center gap-1.5 font-mono text-[11px]', status === 'queued' ? 'text-warn' : 'text-muted')}><span className="size-1.5 rounded-full bg-current" />{status === 'saving' ? 'Saving…' : 'Queued · will sync when online'}</span>}
      {moving && <span className="text-xs font-semibold text-link">Moving · arrows to move, Space to drop, Esc to cancel</span>}
    </span>
  );
}

function BoardCard({ card, onOpen }) {
  const canEdit = useCan('card:edit');
  const me = useAuthStore((s) => s.user?.id);
  const pulse = useBoardStore((s) => s.pulses[card.id]);
  const selecting = useBoardStore((s) => s.selecting);
  const selected = useBoardStore((s) => s.selected.includes(card.id));
  const viewerId = usePresenceStore((s) => Object.values(s.tabs).find((t) => t.cardId === card.id && t.userId !== me)?.userId);
  const viewer = useWorkspaceStore((s) => s.members.find((m) => m.id === viewerId));
  const draggable = canEdit && !selecting && !card.pending;
  const { setNodeRef, listeners, isDragging } = useDraggable({ id: card.id, disabled: !draggable });

  const activate = () => {
    if (card.pending) return;
    if (selecting) useBoardStore.getState().toggleSelected(card.id);
    else onOpen(card.id);
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter' && !isDragging) { e.preventDefault(); activate(); return; }
    if (e.key === ' ' && !draggable) {
      e.preventDefault();
      if (selecting) activate();
      else if (!canEdit) announce('View only. You cannot move cards on this board.');
      return;
    }
    listeners?.onKeyDown?.(e);
  };
  const ring = selected ? '0 0 0 3px var(--primary)' : viewer ? `0 0 0 3px ${viewer.color}` : 'var(--sh-card)';
  return (
    <div ref={setNodeRef} {...listeners} onKeyDown={onKeyDown} onClick={activate} data-card-id={card.id} tabIndex={0}
      role={selecting ? 'checkbox' : 'button'} aria-checked={selecting ? selected : undefined} aria-roledescription={draggable ? 'draggable card' : undefined}
      aria-label={`${card.id}: ${card.title}. ${PRIORITIES[card.priority].label} priority${card.dueDate ? `, ${isOverdue(card) ? 'overdue, was ' : ''}due ${shortDate(card.dueDate)}` : ''}.${selecting ? '' : draggable ? ' Press Space to move, Enter to open.' : ' Press Enter to open.'}`}
      className={cx('relative shrink-0 touch-manipulation rounded-card bg-surface px-3 py-2.5 transition-[box-shadow,transform,opacity] duration-(--t-base) select-none hover:-translate-y-px', draggable ? 'cursor-grab' : 'cursor-pointer', isDragging && 'opacity-35')} style={{ boxShadow: ring }}>
      {pulse && <span aria-hidden="true" data-testid="pulse" className="pointer-events-none absolute -inset-[3px] animate-ring rounded-[18px] border-[3px]" style={{ borderColor: pulse }} />}
      {viewer && <span className="absolute -top-2.5 right-3 rounded-full px-2 text-[11px] leading-5 font-bold text-on-user" style={{ background: viewer.color }}>{viewer.firstName}</span>}
      <span className="flex gap-2">{selecting && <CheckBox checked={selected} />}<span className="min-w-0 flex-1"><CardBody card={card} /></span></span>
    </div>
  );
}
export default memo(BoardCard);
