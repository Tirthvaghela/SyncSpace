import { create } from 'zustand';
import { workspacesApi } from '../services/api/workspaces.js';

const NONE = { workspace: null, role: null, members: [] };

export const useWorkspaceStore = create((set, get) => ({
  ...NONE,
  // Raised whenever the boards this person may open change (a board shared with them or no
  // longer), so board lists know to load again.
  boardsChanged: 0,
  async load() {
    const data = await workspacesApi.current();
    set(data ?? NONE);
  },
  // A member as the server sent it (a role change), mine included: my role follows.
  putMember(member, myId) {
    const members = get().members.some((m) => m.id === member.id)
      ? get().members.map((m) => (m.id === member.id ? member : m))
      : [...get().members, member];
    set({ members, ...(member.id === myId && { role: member.role }) });
  },
  // The workspace's own details changed (renamed in Settings, here or by someone else).
  setWorkspace(workspace) {
    if (get().workspace?.id === workspace.id) set({ workspace: { ...get().workspace, ...workspace } });
  },
  dropMember(userId) {
    set({ members: get().members.filter((m) => m.id !== userId) });
  },
  // No workspace any more (removed, or left): the app goes back to onboarding.
  clear() {
    set(NONE);
  },
  boardsMayHaveChanged() {
    set({ boardsChanged: get().boardsChanged + 1 });
  },
}));

export const memberById = (id) => useWorkspaceStore.getState().members.find((m) => m.id === id);
