import { Activity, Calendar, CheckSquare, FileText, GanttChart, Gauge, Home, Inbox, Kanban, SlidersHorizontal, Users } from 'lucide-react';

export const NAV = [
  { to: '/home', label: 'Home', icon: Home },
  { to: '/tasks', label: 'My Tasks', icon: CheckSquare },
  { to: '/inbox', label: 'Inbox', icon: Inbox, badge: true },
  { to: '/boards', label: 'Boards', icon: Kanban, match: ['/boards', '/b/'] },
  { to: '/notes', label: 'Notes', icon: FileText },
  { to: '/activity', label: 'Activity', icon: Activity },
];
// A board's Calendar and Timeline are views of that board, switched with its view tabs (Board,
// Table, Calendar, Timeline: BoardPage.jsx), so they have no rail entries. These routes still open
// the last board's view (router.jsx), from the command palette or a link.
export const BOARD_VIEW_NAV = [
  { to: '/calendar', label: 'Calendar', icon: Calendar },
  { to: '/timeline', label: 'Timeline', icon: GanttChart },
];
export const ADMIN_NAV = [
  { to: '/members', label: 'Members', icon: Users, action: 'members:view' },
  { to: '/monitoring', label: 'Monitoring', icon: Gauge, action: 'monitoring:view' }, // owners and admins; built in Phase 5
];
// Every role: personal settings for all, workspace sections by permission (features/settings/).
// Shown after the admin section, as the design reference places it.
export const ACCOUNT_NAV = [{ to: '/settings', label: 'Settings', icon: SlidersHorizontal }];
// Later build steps. Each opens a page that says so.
export const UPCOMING = [...NAV, ...ADMIN_NAV].filter((item) => item.preview);
// A board in any of its views (/b/:id, /b/:id?view=timeline) is under Boards.
export const isActive = (item, path) => (item.match ?? [item.to]).some((prefix) => path.startsWith(prefix));
