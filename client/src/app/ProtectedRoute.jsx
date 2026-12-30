import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { Button, Spinner, StateCard } from '../components/ui/index.jsx';
import { pendingQr } from '../features/auth/qrPending.js';
import ForbiddenPage from '../features/system/ForbiddenPage.jsx';
import { useCan } from '../lib/can.js';
import { safeReturnPath } from '../lib/safeReturnPath.js';
import { useAuthStore } from '../stores/authStore.js';
import { useWorkspaceStore } from '../stores/workspaceStore.js';

const Centered = ({ children }) => <main className="flex min-h-dvh items-center justify-center p-4">{children}</main>;

// Waits for the silent refresh, then requires a session (and a workspace, by default).
export function ProtectedRoute({ workspace = true }) {
  const { status, init } = useAuthStore();
  const current = useWorkspaceStore((s) => s.workspace);
  const location = useLocation();

  if (status === 'loading') return <Centered><span role="status" className="flex items-center gap-3 text-muted"><Spinner />Opening SyncSpace</span></Centered>;
  if (status === 'error') return <Centered><StateCard role="alert" title="Can't reach SyncSpace" text="Check your connection and try again."><Button onClick={init}>Try again</Button></StateCard></Centered>;
  if (status === 'out') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (workspace && !current) return <Navigate to="/onboarding" replace />;
  return <Outlet />;
}

// Signed in on a login or sign-up page: back to where the person came from. A phone approving a
// QR sign-in (features/auth/QrApprovePage.jsx) always goes back to /qr while its code is fresh,
// even if a detour (such as "Forgot?") lost the router state, so the code is never dropped silently.
export function GuestRoute() {
  const status = useAuthStore((s) => s.status);
  const from = useLocation().state?.from;
  if (status === 'loading') return <Centered><span role="status" className="flex items-center gap-3 text-muted"><Spinner />Opening SyncSpace</span></Centered>;
  if (status !== 'in') return <Outlet />;
  return <Navigate to={pendingQr({ fresh: true }) ? '/qr' : safeReturnPath(from)} replace />;
}

export function RequirePermission({ action, page, children }) {
  return useCan(action) ? children : <ForbiddenPage page={page} />;
}
