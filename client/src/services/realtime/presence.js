import { newId } from '../../lib/ids.js';
import { useAuthStore } from '../../stores/authStore.js';

const tabId = newId('tab');
let emit = null;
let place = { boardId: null, cardId: null, location: 'Online' };

const send = (extra) => {
  const userId = useAuthStore.getState().user?.id;
  if (emit && userId) emit({ userId, tabId, ...place, ...extra });
};

export function startPresence(send) { emit = send; }
// `hello` asks the other tabs to answer with where they are.
export const announcePresence = () => send({ hello: true });
export const replyToPresence = (entry) => { if (entry.hello && entry.tabId !== tabId) send(); };
export function setPlace(next) {
  place = next;
  send();
}
export function leavePresence() {
  send({ left: true });
  emit = null;
}
window.addEventListener('pagehide', () => send({ left: true }));
