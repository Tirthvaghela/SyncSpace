import { createBrowserRouter, Navigate } from 'react-router-dom';
import AppShell from '../features/shell/AppShell.jsx';
import { UPCOMING } from '../features/shell/nav.js';
import ErrorPage from '../features/system/ErrorPage.jsx';
import NotFoundPage from '../features/system/NotFoundPage.jsx';
import UpcomingPage from '../features/system/UpcomingPage.jsx';
import { lastBoard } from '../lib/lastBoard.js';
import { useAuthStore } from '../stores/authStore.js';
import { GuestRoute, ProtectedRoute, RequirePermission } from './ProtectedRoute.jsx';

// The rail's Calendar: that view of the board opened last, or the board list to pick one.
function LastBoardView({ view }) {
  const id = lastBoard(useAuthStore((s) => s.user?.id));
  return <Navigate to={id ? `/b/${encodeURIComponent(id)}?view=${view}` : '/boards'} replace />;
}

const upcoming = UPCOMING.map(({ to, label, action }) => ({
  path: to,
  element: action
    ? <RequirePermission action={action} page={label}><UpcomingPage title={label} /></RequirePermission>
    : <UpcomingPage title={label} />,
}));

// Pages load on first visit to keep the first download small.
const page = (load, name = 'default') => async () => ({ Component: (await load())[name] });
const authPages = () => import('../features/auth/AuthPages.jsx');
const tokenPages = () => import('../features/auth/TokenPages.jsx');
const onboarding = page(() => import('../features/onboarding/OnboardingPage.jsx'));
const inbox = page(() => import('../features/notifications/InboxPage.jsx'));
const home = page(() => import('../features/home/HomePage.jsx'));
const boards = page(() => import('../features/boards/BoardsPage.jsx'));
const board = page(() => import('../features/boards/BoardPage.jsx'));
const tasks = page(() => import('../features/tasks/MyTasksPage.jsx'));
const activity = page(() => import('../features/activity/ActivityPage.jsx'));
const notes = page(() => import('../features/notes/NotesPage.jsx'));
const note = page(() => import('../features/notes/NoteEditorPage.jsx'));
const settings = page(() => import('../features/settings/SettingsPage.jsx'));
// Owners and admins only; the server refuses everyone else too (GET /api/workspace/monitoring).
const monitoring = async () => {
  const { default: MonitoringPage } = await import('../features/monitoring/MonitoringPage.jsx');
  return { Component: () => <RequirePermission action="monitoring:view" page="Monitoring"><MonitoringPage /></RequirePermission> };
};
// Owners and admins only, like the rest of the admin section.
const members = async () => {
  const { default: MembersPage } = await import('../features/members/MembersPage.jsx');
  return { Component: () => <RequirePermission action="members:view" page="Members"><MembersPage /></RequirePermission> };
};

export const router = createBrowserRouter([
  {
    errorElement: <ErrorPage />,
    HydrateFallback: () => <p role="status" className="p-8 text-center text-muted">Opening SyncSpace</p>,
    children: [
      // Public pages for everyone, signed in or not. Signed-in people get a link into the app.
      { path: '/', lazy: page(() => import('../features/landing/LandingPage.jsx')) },
      { path: '/about', lazy: page(() => import('../features/landing/AboutPage.jsx')) },
      // Integrations were dropped (never built); an old link or bookmark lands on Home.
      { path: '/integrations', element: <Navigate to="/home" replace /> },
      {
        element: <GuestRoute />,
        children: [
          { path: '/login', lazy: page(authPages, 'LoginPage') },
          { path: '/signup', lazy: page(authPages, 'SignupPage') },
          { path: '/forgot', lazy: page(authPages, 'ForgotPage') },
        ],
      },
      // QR sign-in approval on a phone; it asks to log in first if needed (features/auth/QrApprovePage.jsx).
      { path: '/qr', lazy: page(() => import('../features/auth/QrApprovePage.jsx')) },
      { path: '/verify', lazy: page(tokenPages, 'VerifyPage') },
      { path: '/reset/:token', lazy: page(tokenPages, 'ResetPage') },
      { path: '/invite/:token', lazy: page(tokenPages, 'InvitePage') },
      { element: <ProtectedRoute workspace={false} />, children: [{ path: '/onboarding', lazy: onboarding }] },
      {
        element: <ProtectedRoute />,
        children: [{
          element: <AppShell />,
          children: [
            { path: '/home', lazy: home },
            { path: '/inbox', lazy: inbox },
            { path: '/boards', lazy: boards },
            { path: '/b/:boardId', lazy: board, children: [{ path: 'c/:cardId', element: null }] },
            { path: '/members', lazy: members },
            { path: '/tasks', lazy: tasks },
            { path: '/activity', lazy: activity },
            { path: '/notes', lazy: notes },
            { path: '/notes/:noteId', lazy: note },
            { path: '/settings', lazy: settings }, // every role; sections by permission
            { path: '/monitoring', lazy: monitoring },
            { path: '/calendar', element: <LastBoardView view="calendar" /> },
            { path: '/timeline', element: <LastBoardView view="timeline" /> },
            ...upcoming,
            { path: '*', element: <NotFoundPage /> },
          ],
        }],
      },
    ],
  },
]);
