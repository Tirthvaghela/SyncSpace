import { create } from 'zustand';
import { notificationsApi } from '../services/api/notifications.js';
import { toast } from './uiStore.js';

export const useNotificationStore = create((set, get) => ({
  status: 'loading',
  error: null,
  items: [],
  async load() {
    if (!get().items.length) set({ status: 'loading' });
    try {
      set({ items: await notificationsApi.list(), status: 'ready', error: null });
    } catch (error) {
      set({ status: get().items.length ? 'ready' : 'error', error: error.message });
    }
  },
  receive: (item) => set({ items: [item, ...get().items.filter((n) => n.id !== item.id)] }),
  async setRead(id, read) {
    const before = get().items;
    set({ items: before.map((n) => (n.id === id ? { ...n, read } : n)) });
    try {
      await notificationsApi.setRead(id, read);
    } catch (error) {
      set({ items: before });
      toast({ err: true, text: error.message });
    }
  },
  async readAll() {
    const before = get().items;
    set({ items: before.map((n) => ({ ...n, read: true })) });
    try {
      await notificationsApi.readAll();
    } catch (error) {
      set({ items: before });
      toast({ err: true, text: error.message });
    }
  },
}));

export const unreadCount = (state) => state.items.filter((n) => !n.read).length;
