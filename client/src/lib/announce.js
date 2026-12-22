const listeners = new Set();

// Speaks through the live region rendered by <Announcer>.
export const announce = (message) => listeners.forEach((fn) => fn(message));
export function onAnnounce(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
