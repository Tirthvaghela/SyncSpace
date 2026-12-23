import { useState } from 'react';
import { Button, Dialog } from '../../components/ui/index.jsx';
import { newMutationId } from '../../lib/ids.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useAuthStore } from '../../stores/authStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert } from '../auth/parts.jsx';

// "Leave workspace", for everyone but the owner: removes yourself (DELETE
// /workspace/members/:yourId). On success there is no workspace any more, so the app goes to
// onboarding; on failure nothing changes here.
export default function LeaveWorkspaceDialog({ onClose }) {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const me = useAuthStore((s) => s.user);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const name = workspace?.name.split(' · ')[0] ?? 'this workspace';

  const leave = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await workspacesApi.removeMember(me.id, newMutationId());
      toast({ text: `You left ${name}` });
      useWorkspaceStore.getState().clear();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <Dialog title="Leave workspace?" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <p className="leading-relaxed text-text2">You'll lose access to {name} and its boards. Your comments and cards stay. To come back, someone has to invite you again.</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={leave}>Leave workspace</Button>
        </div>
      </div>
    </Dialog>
  );
}
