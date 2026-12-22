import { authApi } from './api/auth.js';

// Signing out after 20 minutes without activity. The server decides (it refuses an idle sign-in on
// every request, refresh and socket connection: server/src/services/auth/sessions.js); this tracks
// what only the browser can see, and tells the server.
//
// - Activity is the person's own input: moving the pointer, pressing keys, clicking or tapping,
//   scrolling, touching. Requests, token refreshes and real-time traffic are not activity, and a tab
//   the person isn't using receives no input, so it never keeps a sign-in going.
// - The time of the last activity is shared by every tab of this browser (localStorage, a time
//   only): activity in one tab keeps the others signed in, and a reload doesn't reset it.
// - The tab that sees the activity reports it (POST /api/auth/activity): at once if it hasn't
//   reported for a minute, otherwise once that minute is up.
// - Every few seconds each signed-in tab checks the shared time; 20 minutes after it, `onIdle` runs.
export const IDLE_TIMEOUT_MS = 20 * 60 * 1000;
export const IDLE_NOTICE = 'You were logged out due to inactivity.';
const REPORT_EVERY_MS = 60 * 1000;
const CHECK_EVERY_MS = 5 * 1000;
const NOTE_EVERY_MS = 1000; // input events come in bursts; one note a second is plenty
const KEY = 'syncspace.lastActivity';
const EVENTS = ['pointermove', 'pointerdown', 'mousemove', 'mousedown', 'keydown', 'wheel', 'scroll', 'touchstart', 'touchmove'];

let memory = 0; // when localStorage can't be used
const readShared = () => {
  try { return Math.max(Number(localStorage.getItem(KEY)) || 0, memory); } catch { return memory; }
};
const writeShared = (time) => {
  memory = Math.max(memory, time);
  try { if (time > (Number(localStorage.getItem(KEY)) || 0)) localStorage.setItem(KEY, String(time)); } catch { /* memory only */ }
};

/** Whether this browser has had no activity for the whole timeout (used to explain a sign-out). */
export const idleNow = (now = Date.now()) => {
  const last = readShared();
  return last > 0 && now - last >= IDLE_TIMEOUT_MS;
};

let current = null;

/**
 * Starts watching for this signed-in tab. `fresh`: the person just signed in, which counts as
 * activity (the server counted it too). Otherwise (a reload) the shared time stays as it was.
 */
export function startIdleWatch({ onIdle, fresh = false }) {
  stopIdleWatch();
  const started = Date.now();
  if (fresh || !readShared()) writeShared(started);
  let lastReport = fresh ? started : 0;
  let lastNote = 0;
  let trailing = null;

  const report = () => {
    lastReport = Date.now();
    authApi.reportActivity().catch(() => {}); // a refused sign-in is handled by the API client
  };
  const onActivity = () => {
    const now = Date.now();
    if (now - lastNote < NOTE_EVERY_MS) return;
    lastNote = now;
    writeShared(now);
    if (now - lastReport >= REPORT_EVERY_MS) report();
    else trailing ??= setTimeout(() => { trailing = null; report(); }, REPORT_EVERY_MS - (now - lastReport));
  };
  const check = () => {
    if (!idleNow()) return;
    stopIdleWatch();
    onIdle();
  };

  EVENTS.forEach((type) => window.addEventListener(type, onActivity, { capture: true, passive: true }));
  const timer = setInterval(check, CHECK_EVERY_MS);
  current = {
    stop() {
      EVENTS.forEach((type) => window.removeEventListener(type, onActivity, { capture: true }));
      clearInterval(timer);
      clearTimeout(trailing);
    },
  };
  check(); // a reload long after the last activity
}

export function stopIdleWatch() {
  current?.stop();
  current = null;
}
