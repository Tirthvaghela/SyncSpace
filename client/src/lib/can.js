import { useWorkspaceStore } from '../stores/workspaceStore.js';
import { roleCan } from './permissions.js';

export const can = (action, resource) => roleCan(useWorkspaceStore.getState().role, action, resource);

export function useCan(action, resource) {
  const role = useWorkspaceStore((state) => state.role);
  return roleCan(role, action, resource);
}
