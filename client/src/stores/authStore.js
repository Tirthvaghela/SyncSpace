import { create } from 'zustand';
import { authApi } from '../services/api/auth.js';
import { setAccessToken, setExpectedUser, setSignedOutHandler } from '../services/api/http.js';
import { startRealtime, stopRealtime } from '../services/realtime/connection.js';
import { IDLE_NOTICE, idleNow, startIdleWatch, stopIdleWatch } from '../services/idle.js';
import { announceSignIn, onSignInElsewhere } from '../services/session.js';
import { useBoardStore } from './boardStore.js';
import { useNotificationStore } from './notificationStore.js';
import { usePresenceStore } from './presenceStore.js';
import { toast, useUiStore } from './uiStore.js';
import { useWorkspaceStore } from './workspaceStore.js';

const SOMEONE_ELSE = 'Someone else signed in to SyncSpace in this browser, so this tab was signed out.';

// status: 'loading' | 'in' | 'out' | 'error'
export const useAuthStore = create((set, get) => ({
  status: 'loading',
  user: null,
  notice: null, // why this tab was signed out, shown on the log-in page

  async init() {
    set({ status: 'loading' });
    try {
      await get().enter(await authApi.refresh());
    } catch (error) {
      set({ status: error.status === 401 ? 'out' : 'error', notice: error.data?.idle ? IDLE_NOTICE : null });
    }
  },
  // `fresh`: a new sign-in (log-in, verification), which counts as activity; a reload does not.
  async enter({ accessToken, user }, { fresh = false } = {}) {
    setAccessToken(accessToken);
    setExpectedUser(user.id);
    set({ user, notice: null });
    await useWorkspaceStore.getState().load();
    await startRealtime();
    set({ status: 'in' });
    startIdleWatch({ fresh, onIdle: () => get().endIdle() });
    if (useWorkspaceStore.getState().workspace) useNotificationStore.getState().load();
  },
  // 20 minutes without activity (services/idle.js): the server ends the sign-in (and its sockets),
  // and this tab is signed out whether or not the server could be told, because the server refuses
  // an idle sign-in by itself anyway.
  async endIdle() {
    try {
      await authApi.logout();
    } catch { /* already refused or unreachable: the server ends it by itself */ }
    get().clear(IDLE_NOTICE);
  },
  async login(values) {
    const session = await authApi.login(values);
    announceSignIn(session.user.id);
    await get().enter(session, { fresh: true });
  },
  // A sign-in the server already issued (QR sign-in: features/auth/QrSignIn.jsx), like login().
  async adopt(session) {
    announceSignIn(session.user.id);
    await get().enter(session, { fresh: true });
  },
  // The password goes straight to the server: it is never kept here.
  async verify(token, password) {
    const session = await authApi.verify(token, password);
    announceSignIn(session.user.id);
    await get().enter(session, { fresh: true });
  },
  // Stays signed in when the server can't be told, because the session would still be open.
  async logout() {
    try {
      await authApi.logout();
    } catch (error) {
      toast({ err: true, text: `Couldn't log out. ${error.message}` }, 7000);
      return false;
    }
    get().clear();
    return true;
  },
  // The signed-in person's profile, as the server answered it (a name changed in Settings).
  setUser(user) {
    if (get().user?.id === user.id) set({ user: { ...get().user, ...user } });
  },
  clear(notice = null) {
    stopIdleWatch();
    stopRealtime();
    setAccessToken(null);
    setExpectedUser(null);
    [useBoardStore, useNotificationStore, usePresenceStore, useWorkspaceStore].forEach((s) => s.setState(s.getInitialState(), true));
    useUiStore.setState({ toasts: [], paletteOpen: false });
    set({ status: 'out', user: null, notice });
  },
}));

// A refused refresh signs the tab out; if the sign-in went idle (the server says so, or this browser
// has been idle as long), the log-in page says why.
setSignedOutHandler(({ someoneElse, idle }) => useAuthStore.getState().clear(someoneElse ? SOMEONE_ELSE : (idle || idleNow()) ? IDLE_NOTICE : null));
onSignInElsewhere((userId) => {
  const { user, clear } = useAuthStore.getState();
  if (user && user.id !== userId) clear(SOMEONE_ELSE);
});
