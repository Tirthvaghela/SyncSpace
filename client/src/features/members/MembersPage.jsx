import { UserPlus } from 'lucide-react';
import { useState } from 'react';
import Can from '../../components/Can.jsx';
import { Avatar, Button, Dialog, inputClass, ScreenState, StateCard } from '../../components/ui/index.jsx';
import { newMutationId } from '../../lib/ids.js';
import { memberActions, ROLE_LABELS } from '../../lib/memberRules.js';
import { useResource } from '../../lib/useResource.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useAuthStore } from '../../stores/authStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert } from '../auth/parts.jsx';
import InviteDialog from '../boards/InviteDialog.jsx';
import Page from '../shell/Page.jsx';
import PendingInvitations from './PendingInvitations.jsx';

// Statuses after which the list on screen may be out of date: load it again.
const STALE = [403, 404, 409];

function RemoveDialog({ member, busy, error, onConfirm, onClose }) {
  return (
    <Dialog title="Remove member?" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <p className="leading-relaxed text-text2">{member.name} will lose access to this workspace and its boards at once. Their comments and cards stay.</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={onConfirm}>Remove {member.firstName}</Button>
        </div>
      </div>
    </Dialog>
  );
}

// Owners and admins (route: 'members:view'). Changes go to the server first; the list changes
// only with its answer (or a workspace:member-* event), never on its own.
export default function MembersPage() {
  const { workspace, role, members } = useWorkspaceStore();
  const me = useAuthStore((s) => s.user);
  const { status, error: loadError, reload } = useResource(() => useWorkspaceStore.getState().load(), []);
  const [busy, setBusy] = useState({}); // userId -> true while a request runs
  const [error, setError] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [removeError, setRemoveError] = useState(null);
  const [inviting, setInviting] = useState(false);
  // Owners and admins only, as this page is; loaded again after a new invitation.
  const invitations = useResource(workspacesApi.invitations, []);

  const run = async (member, request) => {
    if (busy[member.id]) return false;
    setBusy((b) => ({ ...b, [member.id]: true }));
    setError(null);
    try {
      await request();
      return true;
    } catch (err) {
      if (STALE.includes(err.status)) useWorkspaceStore.getState().load().catch(() => {});
      throw err;
    } finally {
      setBusy((b) => ({ ...b, [member.id]: false }));
    }
  };

  const changeRole = (member, next) => run(member, async () => {
    const { member: updated } = await workspacesApi.changeRole(member.id, next, newMutationId());
    useWorkspaceStore.getState().putMember(updated, me?.id);
    toast({ text: `${member.firstName} is now ${ROLE_LABELS[updated.role] === 'Admin' ? 'an Admin' : `a ${ROLE_LABELS[updated.role]}`}` });
  }).catch((err) => setError(`Couldn't change ${member.firstName}'s role. ${err.message}`));

  const remove = () => run(removing, async () => {
    setRemoveError(null);
    await workspacesApi.removeMember(removing.id, newMutationId());
    useWorkspaceStore.getState().dropMember(removing.id);
    toast({ text: `${removing.firstName} was removed` });
    setRemoving(null);
  }).catch((err) => setRemoveError(err.message));

  const actor = { role, userId: me?.id };
  return (
    <Page crumb={workspace?.name.split(' · ')[0]} page="Members" title="Members" accent={members.length || undefined}
      actions={<Can action="workspace:invite"><Button onClick={() => setInviting(true)}><UserPlus size={16} aria-hidden="true" />Invite</Button></Can>}>
      <ScreenState status={members.length ? 'ready' : status} error={loadError} onRetry={reload}>
        {!members.length && <StateCard title="No members" text="Invite people to work in this workspace."><Can action="workspace:invite"><Button onClick={() => setInviting(true)}><UserPlus size={16} aria-hidden="true" />Invite people</Button></Can></StateCard>}
        {members.length > 0 && (
          <div className="flex flex-col gap-3 px-1 pb-4">
            <FormAlert>{error}</FormAlert>
            <ul aria-label="Workspace members" className="flex flex-col gap-2">
              {members.map((member) => {
                const actions = memberActions(actor, member);
                const working = Boolean(busy[member.id]);
                return (
                  <li key={member.id} data-member-id={member.id} className="flex flex-wrap items-center gap-3 rounded-pane bg-surface p-4">
                    <Avatar user={member} size={40} />
                    <div className="flex min-w-0 flex-1 basis-48 flex-col">
                      <span className="font-bold">{member.name}{member.id === me?.id && <span className="font-normal text-muted"> (you)</span>}</span>
                      <span className="truncate text-[13px] text-muted">{member.email}</span>
                    </div>
                    {actions.roles.length > 0 ? (
                      <select aria-label={`Role of ${member.name}`} value={member.role} disabled={working}
                        onChange={(e) => changeRole(member, e.target.value)} className={`${inputClass} w-36`}>
                        {actions.roles.map((r) => <option key={r} value={r}>{ROLE_LABELS[r]}</option>)}
                      </select>
                    ) : (
                      <span data-testid="role" className="eyebrow w-36 text-center">{ROLE_LABELS[member.role]}</span>
                    )}
                    {actions.remove
                      ? <Button variant="ghost" size="sm" disabled={working} onClick={() => { setRemoveError(null); setRemoving(member); }}>Remove</Button>
                      : <span aria-hidden="true" className="w-[86px]" />}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </ScreenState>
      <PendingInvitations resource={invitations} />
      {removing && <RemoveDialog member={removing} busy={Boolean(busy[removing.id])} error={removeError} onConfirm={remove} onClose={() => setRemoving(null)} />}
      {inviting && <InviteDialog onClose={() => setInviting(false)} onInvited={invitations.reload} />}
    </Page>
  );
}
