import { Check, Mail } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Panel, ScreenState, SectionTitle, StateCard, Tabs, Toggle } from '../../components/ui/index.jsx';
import { dayOf, todayISO } from '../../lib/dates.js';
import { useResource } from '../../lib/useResource.js';
import { notificationsApi } from '../../services/api/notifications.js';
import { unreadCount, useNotificationStore } from '../../stores/notificationStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Page from '../shell/Page.jsx';
import NotificationRow from './NotificationRow.jsx';

const FILTERS = [['all', 'All', () => true], ['unread', 'Unread', (n) => !n.read], ['mention', 'Mentions', (n) => n.type === 'mention'], ['assignment', 'Assignments', (n) => n.type === 'assignment'], ['due', 'Due dates', (n) => n.type === 'due']];
const TYPES = [['mention', 'Mentions'], ['assignment', 'Assignments'], ['due', 'Due dates'], ['comment', 'Comments on my cards'], ['role', 'Role changes']];

export function Preferences() {
  const { status, data, error, reload, setData } = useResource(notificationsApi.preferences, []);
  const change = async (type, channel, value) => {
    const before = data;
    const next = { ...data, [type]: { ...data[type], [channel]: value } };
    setData(() => next);
    try {
      await notificationsApi.savePreferences(next);
    } catch (err) {
      setData(() => before);
      toast({ err: true, text: `Couldn't save. ${err.message}` });
    }
  };
  return (
    <Panel>
      <SectionTitle className="mb-3">Notify me</SectionTitle>
      <ScreenState status={status} error={error} onRetry={reload}>
        {data && (
          <div role="group" aria-label="Notification preferences">
            <div aria-hidden="true" className="eyebrow grid grid-cols-[minmax(0,1fr)_56px_56px] text-center text-[10.5px]"><span className="text-left">Type</span><span>In-app</span><span>Email</span></div>
            {TYPES.map(([type, label]) => (
              <div key={type} className="grid grid-cols-[minmax(0,1fr)_56px_56px] items-center justify-items-center">
                <span className="justify-self-start font-semibold">{label}</span>
                <Toggle label={`${label}: in-app`} checked={data[type].inApp} onChange={(v) => change(type, 'inApp', v)} />
                <Toggle label={`${label}: email`} checked={data[type].email} onChange={(v) => change(type, 'email', v)} />
              </div>
            ))}
          </div>
        )}
      </ScreenState>
    </Panel>
  );
}

export default function InboxPage() {
  const { status, error, items, load, readAll } = useNotificationStore();
  const unread = useNotificationStore(unreadCount);
  const { role, workspace } = useWorkspaceStore();
  const [tab, setTab] = useState('all');
  const shown = items.filter(FILTERS.find(([id]) => id === tab)[2]);
  // The local day the notification arrived, not its UTC date (which is the day before for part
  // of the morning east of UTC).
  const isToday = (n) => dayOf(n.createdAt) === todayISO();
  const groups = [['Today', shown.filter(isToday)], ['Earlier', shown.filter((n) => !isToday(n))]].filter(([, list]) => list.length);
  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="Inbox" title="Inbox" accent={unread || undefined} viewOnly={role === 'viewer'}
      actions={<Button variant="surface" disabled={!unread} onClick={readAll}><Check size={15} aria-hidden="true" />Mark all read</Button>}>
      <div className="flex flex-col gap-4 pb-4 lg:flex-row lg:items-start">
        <div className="flex min-w-0 flex-1 flex-col items-start gap-3.5">
          <Tabs label="Filter notifications" value={tab} onChange={setTab} tabs={FILTERS.map(([id, label, test]) => ({ id, label: `${label} ${items.filter(test).length}` }))} />
          <div className="w-full">
            <ScreenState status={status} error={error} onRetry={load}>
              {!groups.length ? (
                <StateCard title="All caught up" text={tab === 'all' ? 'Mentions, assignments and due dates will show here.' : 'Nothing matches this filter.'}>
                  {tab === 'all'
                    ? <Link to="/tasks" className="inline-flex min-h-11 items-center font-semibold text-link">Go to My Tasks</Link>
                    : <Button variant="ghost" onClick={() => setTab('all')}>Show all</Button>}
                </StateCard>
              ) : (
                <Panel className="flex flex-col gap-1 p-2.5">
                  {groups.map(([name, list]) => <section key={name} aria-label={name}><h2 className="eyebrow px-3.5 pt-2.5 pb-1 text-[11px]">{name}</h2>{list.map((item) => <NotificationRow key={item.id} item={item} />)}</section>)}
                </Panel>
              )}
            </ScreenState>
          </div>
        </div>
        <div className="flex flex-col gap-4 lg:w-[360px] lg:shrink-0">
          <Preferences />
          <div className="flex gap-2.5 rounded-panel bg-primary-tint px-[18px] py-4 text-[13.5px] text-primary-ink"><Mail size={17} className="shrink-0" aria-hidden="true" /><span>Email digests go out at 8:00 your time. Mentions are always sent right away.</span></div>
        </div>
      </div>
    </Page>
  );
}
