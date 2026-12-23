import { Clock } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Avatar, cx } from '../../components/ui/index.jsx';
import { timeLabel } from '../../lib/dates.js';
import { useNotificationStore } from '../../stores/notificationStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

export const TYPE_LABELS = { mention: 'Mention', assignment: 'Assignment', due: 'Due date', comment: 'Comment', role: 'Workspace' };

export default function NotificationRow({ item, onOpen, compact }) {
  const actor = useWorkspaceStore((s) => s.members.find((m) => m.id === item.actorId));
  const setRead = useNotificationStore((s) => s.setRead);
  const navigate = useNavigate();
  const open = () => {
    if (!item.read) setRead(item.id, true);
    onOpen?.();
    if (item.cardId) navigate(`/b/${item.boardId}/c/${item.cardId}`);
  };
  return (
    <div data-testid="notification" className={cx('flex items-start rounded-[20px]', !item.read && 'bg-unread')}>
      <button type="button" onClick={open} className="flex min-w-0 flex-1 items-start gap-3 rounded-[20px] p-3 text-left hover:bg-sunken">
        {actor ? <Avatar user={actor} size={36} /> : <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent-tint text-warn"><Clock size={17} aria-hidden="true" /></span>}
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span>{item.type === 'due' ? <><span className="font-mono text-[13px]">{item.cardId}</span> {item.text}</> : <><b>{actor?.firstName ?? 'Someone'}</b> {item.text} <span className="font-mono text-[13px]">{item.cardId}</span></>}</span>
          {!compact && item.quote && <span className="rounded-[4px_16px_16px_16px] bg-surface px-3 py-2.5 break-words">{item.quote}</span>}
          <span className="eyebrow text-[11px]">{TYPE_LABELS[item.type]}</span>
        </span>
        <span className="font-mono text-[11.5px] text-muted uppercase">{timeLabel(item.createdAt)}</span>
      </button>
      <button type="button" aria-label={item.read ? 'Mark as unread' : 'Mark as read'} title={item.read ? 'Mark as unread' : 'Mark as read'} onClick={() => setRead(item.id, !item.read)} className="flex size-11 shrink-0 items-center justify-center">
        <span className={cx('size-2.5 rounded-full', item.read ? 'border-2 border-strong' : 'bg-accent')} />
      </button>
    </div>
  );
}
