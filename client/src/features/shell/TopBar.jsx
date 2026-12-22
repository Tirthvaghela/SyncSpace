import { Bell, Check, Eye, Monitor, Moon, Search, Sun, WifiOff } from 'lucide-react';
import { useMemo } from 'react';
import { Avatar, cx, IconButton, Kbd, MenuItem, Popover, Spinner } from '../../components/ui/index.jsx';
import { useAuthStore } from '../../stores/authStore.js';
import { unreadCount, useNotificationStore } from '../../stores/notificationStore.js';
import { onlineUsers, usePresenceStore } from '../../stores/presenceStore.js';
import { useUiStore } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { NotificationsPanel } from '../notifications/NotificationsPanel.jsx';

const CONNECTION = {
  live: ['Live', 'bg-surface text-ink'],
  reconnecting: ['Reconnecting', 'bg-recon text-on-recon'],
  offline: ['Offline', 'bg-panel2 text-on-panel'],
  unavailable: ['Live updates off', 'bg-surface text-muted'], // the API works; only real-time is missing
};
const THEMES = [['light', 'Light', Sun], ['dark', 'Dark', Moon], ['system', 'System', Monitor]];

export function usePeople() {
  const tabs = usePresenceStore((s) => s.tabs);
  const me = useAuthStore((s) => s.user?.id);
  const members = useWorkspaceStore((s) => s.members);
  return useMemo(() => onlineUsers(tabs, me)
    .map((entry) => ({ ...entry, user: members.find((m) => m.id === entry.userId) }))
    .filter((entry) => entry.user), [tabs, me, members]);
}

function Presence() {
  const people = usePeople();
  if (!people.length) return null;
  return (
    <Popover label="Online now" width={280} align="end" trigger={(props) => (
      <button type="button" {...props} aria-label={`${people.length} online`} className="hidden h-11 items-center pl-2 md:flex">
        {people.slice(0, 4).map(({ user }) => <Avatar key={user.id} user={user} size={30} ring="var(--canvas)" className="-ml-1.5" />)}
      </button>
    )}>
      {people.map(({ user, location }) => (
        <div key={user.id} className="flex items-center gap-3 p-2"><Avatar user={user} size={32} /><div className="text-[13px]"><div className="font-bold">{user.name}</div><div className="text-muted">{location}</div></div></div>
      ))}
    </Popover>
  );
}

function ThemeMenu() {
  const { theme, setTheme } = useUiStore();
  const Icon = THEMES.find(([id]) => id === theme)[2];
  return (
    <Popover label="Theme" width={170} align="end" trigger={(props) => <IconButton {...props} label={`Theme: ${theme}`} className="glass-panel"><Icon size={18} strokeWidth={1.8} /></IconButton>}>
      {(close) => THEMES.map(([id, label, ItemIcon]) => (
        <MenuItem key={id} icon={ItemIcon} aria-pressed={theme === id} onClick={() => { setTheme(id); close(); }}><span className="flex-1">{label}</span>{theme === id && <Check size={15} />}</MenuItem>
      ))}
    </Popover>
  );
}

export default function TopBar({ crumb, page, viewOnly }) {
  const { connection, setPalette } = useUiStore();
  const unread = useNotificationStore(unreadCount);
  const [label, tone] = CONNECTION[connection];
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 md:gap-4">
      <div className="eyebrow flex min-w-0 flex-1 items-center gap-2 whitespace-nowrap">
        <span className="max-sm:hidden">{crumb}</span><span aria-hidden="true" className="max-sm:hidden">/</span><span className="truncate text-ink">{page}</span>
        {viewOnly && <span className="flex h-[26px] shrink-0 items-center gap-1.5 rounded-full bg-surface px-2.5 text-ink"><Eye size={13} aria-hidden="true" />View only</span>}
      </div>
      <button type="button" onClick={() => setPalette(true)} aria-label="Search, jump to, or run a command"
        className="flex size-11 shrink-0 items-center justify-center gap-2.5 rounded-full glass-panel text-muted md:h-12 md:w-[240px] md:justify-start md:pr-2 md:pl-[18px] xl:w-[440px]">
        <Search size={17} className="shrink-0 text-ink" aria-hidden="true" />
        <span className="flex-1 truncate text-left max-md:hidden">Search, jump to, or run a command</span>
        <span className="flex gap-1 max-xl:hidden"><Kbd>Ctrl</Kbd><Kbd>K</Kbd></span>
      </button>
      <div className="flex items-center justify-end gap-1.5 md:flex-1 md:gap-2.5">
        <Presence />
        <div role="status" data-testid="connection" className={cx('flex h-10 items-center gap-2 rounded-full px-3 font-mono text-xs font-semibold tracking-wider uppercase md:px-3.5', tone)}>
          {connection === 'live' && <span className="size-2 animate-live rounded-full bg-accent" />}
          {connection === 'reconnecting' && <Spinner />}
          {connection === 'offline' && <WifiOff size={14} aria-hidden="true" />}
          <span className="max-sm:sr-only">{label}</span>
        </div>
        <Popover label="Notifications" width={380} align="end" trigger={(props) => (
          <IconButton {...props} label={unread ? `Notifications, ${unread} unread` : 'Notifications'} className="glass-panel">
            <Bell size={18} strokeWidth={1.8} />
            {unread > 0 && <span className="absolute top-2 right-2.5 size-[9px] rounded-full border-2 border-surface bg-accent" />}
          </IconButton>
        )}>{(close) => <NotificationsPanel close={close} />}</Popover>
        <ThemeMenu />
      </div>
    </header>
  );
}
