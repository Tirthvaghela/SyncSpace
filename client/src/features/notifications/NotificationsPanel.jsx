import { Link } from 'react-router-dom';
import { Button, ScreenState, SectionTitle } from '../../components/ui/index.jsx';
import { unreadCount, useNotificationStore } from '../../stores/notificationStore.js';
import NotificationRow from './NotificationRow.jsx';

export function NotificationsPanel({ close }) {
  const { status, error, items, load, readAll } = useNotificationStore();
  const unread = useNotificationStore(unreadCount);
  return (
    <div className="flex flex-col gap-1 p-1">
      <div className="flex items-center gap-2 px-2"><SectionTitle className="flex-1">Notifications</SectionTitle><Button variant="ghost" size="sm" disabled={!unread} onClick={readAll}>Mark all read</Button></div>
      <ScreenState status={status} error={error} onRetry={load}>
        {!items.length && <p className="p-4 text-center text-muted">You're all caught up.</p>}
        {items.slice(0, 5).map((item) => <NotificationRow key={item.id} item={item} compact onOpen={close} />)}
      </ScreenState>
      <Link to="/inbox" onClick={close} className="flex min-h-11 items-center justify-center font-semibold text-link">Open inbox</Link>
    </div>
  );
}
