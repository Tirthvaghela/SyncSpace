import { MoreHorizontal, SlidersHorizontal } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Avatar, cx, MenuItem, Popover, PreviewBadge } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { canLeave } from '../../lib/memberRules.js';
import { useAuthStore } from '../../stores/authStore.js';
import { unreadCount, useNotificationStore } from '../../stores/notificationStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
// Loaded when first opened, so the form code it shares with the sign-in pages stays out of the
// first download.
const LeaveWorkspaceDialog = lazy(() => import('../members/LeaveWorkspaceDialog.jsx'));
import { ACCOUNT_NAV, ADMIN_NAV, isActive, NAV } from './nav.js';

function NavLink({ item, className, caption }) {
  const { pathname, search } = useLocation();
  const unread = useNotificationStore(unreadCount);
  const active = isActive(item, pathname, search);
  const count = item.badge ? unread : 0;
  const label = item.label + (item.preview ? ' (Preview)' : '') + (count ? `, ${count} unread` : '');
  return (
    <Link to={item.to} aria-label={label} title={label} aria-current={active ? 'page' : undefined}
      className={cx('relative flex size-11 shrink-0 items-center justify-center rounded-[14px]', active ? 'bg-inverse text-on-inverse' : 'text-muted hover:bg-sunken', className)}>
      <item.icon size={20} strokeWidth={1.8} aria-hidden="true" />
      {caption && <span className="text-[10px] font-semibold">{item.label}</span>}
      {count > 0 && <span className="absolute top-0.5 right-0.5 min-w-[18px] rounded-full border-2 border-surface bg-accent px-1 text-center font-mono text-[10px] leading-[14px] font-semibold text-on-accent">{count}</span>}
    </Link>
  );
}

const useAdminNav = () => (useCan('members:view') ? ADMIN_NAV : []);

export function UserMenu({ children }) {
  const { user, logout } = useAuthStore();
  const role = useWorkspaceStore((s) => s.role);
  const [leaving, setLeaving] = useState(false);
  return (
    <>
      <Popover label="Account" width={240} trigger={children}>
        {(close) => (
          <>
            <div className="px-2.5 py-2"><div className="font-bold">{user?.name}</div><div className="text-[13px] text-muted">{user?.email}</div><div className="eyebrow mt-1">{role}</div></div>
            <Link to="/settings" onClick={close} className="flex min-h-11 items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-semibold hover:bg-sunken">
              <SlidersHorizontal size={15} aria-hidden="true" />Settings
            </Link>
            {canLeave(role) && <MenuItem danger onClick={() => { close(); setLeaving(true); }}>Leave workspace</MenuItem>}
            <MenuItem onClick={logout}>Log out</MenuItem>
          </>
        )}
      </Popover>
      {leaving && <Suspense fallback={null}><LeaveWorkspaceDialog onClose={() => setLeaving(false)} /></Suspense>}
    </>
  );
}

export function Rail() {
  const user = useAuthStore((s) => s.user);
  const workspace = useWorkspaceStore((s) => s.workspace);
  const admin = useAdminNav();
  return (
    <nav aria-label="Main" className="hidden w-[72px] shrink-0 flex-col items-center gap-1.5 overflow-y-auto rounded-panel py-3.5 glass-panel lg:flex">
      <Link to="/home" aria-label={workspace?.name} title={workspace?.name} className="display mb-3 flex size-11 shrink-0 items-center justify-center rounded-[14px] bg-panel text-lg text-accent">{workspace?.badge}</Link>
      {NAV.map((item) => <NavLink key={item.to} item={item} />)}
      <div className="my-2 h-px w-6 shrink-0 bg-line" />
      {admin.map((item) => <NavLink key={item.to} item={item} />)}
      {ACCOUNT_NAV.map((item) => <NavLink key={item.to} item={item} />)}
      <div className="flex-1" />
      <UserMenu>
        {(props) => (
          <button type="button" {...props} aria-label={`Account: ${user?.name}`} className="relative flex size-11 shrink-0 items-center justify-center rounded-full">
            <Avatar user={user} size={40} />
            <span className="absolute right-0 bottom-0 size-3 rounded-full border-[2.5px] border-surface bg-online" />
          </button>
        )}
      </UserMenu>
    </nav>
  );
}

export function BottomBar() {
  const rest = [...NAV.slice(4), ...useAdminNav(), ...ACCOUNT_NAV];
  const { pathname, search } = useLocation();
  const role = useWorkspaceStore((s) => s.role);
  const [leaving, setLeaving] = useState(false);
  return (
    <>
    {leaving && <Suspense fallback={null}><LeaveWorkspaceDialog onClose={() => setLeaving(false)} /></Suspense>}
    <nav aria-label="Main" className="fixed inset-x-3 bottom-3 z-20 flex justify-around rounded-panel p-1.5 glass-panel lg:hidden">
      {NAV.slice(0, 4).map((item) => <NavLink key={item.to} item={item} caption className="h-13 w-16 flex-col gap-0.5" />)}
      <Popover label="More" align="end" width={230} trigger={(props) => (
        <button type="button" {...props} className={cx('flex h-13 w-16 flex-col items-center justify-center gap-0.5 rounded-[14px]', rest.some((i) => isActive(i, pathname, search)) ? 'bg-inverse text-on-inverse' : 'text-muted')}>
          <MoreHorizontal size={20} aria-hidden="true" /><span className="text-[10px] font-semibold">More</span>
        </button>
      )}>
        {(close) => (
          <>
            {rest.map((item) => (
              <Link key={item.to} to={item.to} onClick={close} className="flex min-h-11 items-center gap-2.5 rounded-xl px-2.5 text-[13px] font-semibold hover:bg-sunken">
                <item.icon size={15} aria-hidden="true" /><span className="flex-1">{item.label}</span>{item.preview && <PreviewBadge />}
              </Link>
            ))}
            {canLeave(role) && <MenuItem danger onClick={() => { close(); setLeaving(true); }}>Leave workspace</MenuItem>}
            <MenuItem onClick={() => useAuthStore.getState().logout()}>Log out</MenuItem>
          </>
        )}
      </Popover>
    </nav>
    </>
  );
}
