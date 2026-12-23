import { create } from 'zustand';

// One entry per open tab, so a person with two tabs stays online when one closes.
export const usePresenceStore = create((set, get) => ({
  tabs: {},
  update(entry) {
    const tabs = { ...get().tabs };
    if (entry.left) delete tabs[entry.tabId];
    else tabs[entry.tabId] = entry;
    set({ tabs });
  },
  clear: () => set({ tabs: {} }),
}));

export const onlineUsers = (tabs, selfId) =>
  [...new Map(Object.values(tabs).filter((t) => t.userId !== selfId).map((t) => [t.userId, t])).values()];
