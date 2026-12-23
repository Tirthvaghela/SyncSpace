import { create } from 'zustand';
import { newId } from '../lib/ids.js';

const THEME_KEY = 'syncspace.theme';
const media = window.matchMedia('(prefers-color-scheme: dark)');
const readTheme = () => {
  try { return localStorage.getItem(THEME_KEY) ?? 'light'; } catch { return 'light'; }
};
// Whether this browser has opened search (Ctrl/⌘ K or /) yet: one of the Home "Get started" steps.
const SEARCH_TRIED_KEY = 'syncspace.tips.searchTried';
const readSearchTried = () => {
  try { return localStorage.getItem(SEARCH_TRIED_KEY) === '1'; } catch { return false; }
};
const resolve = (theme) => (theme === 'system' ? (media.matches ? 'dark' : 'light') : theme);
const paint = (theme) => { document.documentElement.dataset.theme = resolve(theme); };

export const useUiStore = create((set, get) => ({
  // The real-time socket only: 'live' | 'reconnecting' | 'offline', or 'unavailable' when the
  // server does not offer real-time updates at all (no Socket.io endpoint).
  connection: 'live',
  serverReachable: true, // whether the last API request got any answer from the server
  theme: readTheme(), // 'light' | 'dark' | 'system'
  paletteOpen: false,
  shortcutsOpen: false, // the keyboard shortcuts list (?)
  searchTried: readSearchTried(),
  toasts: [],

  setConnection: (connection) => set({ connection }),
  setServerReachable: (serverReachable) => { if (get().serverReachable !== serverReachable) set({ serverReachable }); },
  setPalette(paletteOpen) {
    if (paletteOpen && !get().searchTried) {
      try { localStorage.setItem(SEARCH_TRIED_KEY, '1'); } catch { /* not remembered */ }
      set({ searchTried: true });
    }
    set({ paletteOpen });
  },
  setShortcuts: (shortcutsOpen) => set({ shortcutsOpen }),
  setTheme(theme) {
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* not remembered */ }
    paint(theme);
    set({ theme });
  },
  toast(toast, duration = 5000) {
    const id = newId('t');
    set({ toasts: [...get().toasts.slice(-2), { ...toast, id }] });
    if (duration) setTimeout(() => get().dismiss(id), duration);
  },
  dismiss: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),
}));

paint(readTheme());
media.addEventListener('change', () => paint(useUiStore.getState().theme));

export const toast = (...args) => useUiStore.getState().toast(...args);
export const isLive = () => useUiStore.getState().connection === 'live';
// Writes go out over HTTP when the socket is live, or when there is no socket to wait for.
// While it is reconnecting they wait, so they replay in order after the room is rejoined.
export const canSend = () => ['live', 'unavailable'].includes(useUiStore.getState().connection);
