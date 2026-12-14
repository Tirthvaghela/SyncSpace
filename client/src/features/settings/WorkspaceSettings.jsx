import { ArrowRight, Building2, Crown, UserPlus, Users } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import Can from '../../components/Can.jsx';
import { Avatar, Button, CheckBox, Dialog, inputClass, Panel } from '../../components/ui/index.jsx';
import { badgeFor } from '../../lib/badge.js';
import { newMutationId } from '../../lib/ids.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useAuthStore } from '../../stores/authStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert, useZodForm } from '../auth/parts.jsx';
import { workspaceNameSchema } from '../auth/schemas.js';
import InviteDialog from '../boards/InviteDialog.jsx';
import { Heading } from './PersonalSettings.jsx';

// Workspace settings (owners and admins) and ownership (the owner). The server checks every one
// of these again; hiding them here is only for people who can't use them. Members and invitations
// stay on the Members page: this links to it and reuses its invite dialog, nothing more.

const ROLE_ORDER = ['owner', 'admin', 'member', 'viewer'];
const ROLE_PLURAL = { owner: ['owner', 'owners'], admin: ['admin', 'admins'], member: ['member', 'members'], viewer: ['Viewer', 'Viewers'] };

export function WorkspacePanel() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const members = useWorkspaceStore((s) => s.members);
  const form = useZodForm(workspaceNameSchema, { name: workspace.name });
  const [error, setError] = useState(null);
  const [inviting, setInviting] = useState(false);
  const name = form.watch('name').trim().replace(/\s+/g, ' ');
  const badge = badgeFor(name || workspace.name, workspace.slug);

  const save = form.handleSubmit(async (values) => {
    setError(null);
    // The name this form started from: someone else's rename meanwhile is refused, not replaced.
    const from = form.formState.defaultValues.name;
    try {
      const updated = await workspacesApi.rename(values.name, from);
      useWorkspaceStore.getState().setWorkspace(updated);
      form.reset({ name: updated.name });
      toast({ text: 'Workspace renamed.' });
    } catch (err) {
      setError(err.message);
      if (err.status === 409) {
        // Renamed by someone else meanwhile: show the name it has now, and edit from that.
        await useWorkspaceStore.getState().load();
        const now = useWorkspaceStore.getState().workspace;
        if (now) form.reset({ name: now.name });
      }
    }
  });

  const counts = ROLE_ORDER.map((role) => [role, members.filter((m) => m.role === role).length]).filter(([, n]) => n);
  return (
    <Panel aria-labelledby="settings-workspace" data-testid="settings-workspace">
      <Heading icon={Building2} id="settings-workspace">Workspace</Heading>
      <form onSubmit={save} noValidate className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <div className="flex items-end gap-3.5">
          <div className="flex shrink-0 flex-col items-center gap-1.5">
            <span data-testid="badge-preview" aria-label={`Badge: ${badge}`} role="img"
              className="display flex size-[52px] items-center justify-center rounded-[16px] bg-panel text-[22px] text-accent">{badge}</span>
            <span className="text-[11px] text-muted">Badge</span>
          </div>
          {form.input('name', 'Workspace name', { maxLength: 60, autoComplete: 'organization' }, { className: 'min-w-0 flex-1' })}
        </div>
        <p className="text-[12.5px] text-muted">The badge comes from the name. The workspace URL ({workspace.slug}) doesn't change.</p>
        <div className="flex justify-end">
          <Button type="submit" busy={form.formState.isSubmitting} disabled={name === workspace.name}>Save name</Button>
        </div>
      </form>

      <div className="mt-5 flex flex-col gap-3 border-t border-line pt-5">
        <div className="flex items-center gap-2 font-bold"><Users size={16} aria-hidden="true" />Members</div>
        <p className="text-[13.5px] text-text2" data-testid="member-counts">
          {counts.map(([role, n]) => `${n} ${ROLE_PLURAL[role][n === 1 ? 0 : 1]}`).join(' · ')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Link to="/members" className="inline-flex h-11 items-center gap-2 rounded-full bg-sunken px-[18px] text-sm font-semibold hover:bg-line">
            Manage members and roles<ArrowRight size={15} aria-hidden="true" />
          </Link>
          <Can action="workspace:invite">
            <Button variant="tint" onClick={() => setInviting(true)}><UserPlus size={15} aria-hidden="true" />Invite people</Button>
          </Can>
        </div>
      </div>
      {inviting && <InviteDialog onClose={() => setInviting(false)} />}
    </Panel>
  );
}

function TransferDialog({ target, workspaceName, onClose, onDone }) {
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // One id for this decision: trying again after a lost answer repeats it, never a second transfer.
  const [clientMutationId] = useState(newMutationId);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await workspacesApi.transferOwnership(target.id, clientMutationId);
      onDone();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <Dialog title="Transfer ownership?" onClose={busy ? () => {} : onClose}>
      <div className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <div className="flex items-center gap-3 rounded-[18px] bg-sunken p-3.5"><Avatar user={target} size={40} /><div className="min-w-0"><div className="font-bold">{target.name}</div><div className="truncate text-[13px] text-muted">{target.email}</div></div></div>
        <ul className="flex list-disc flex-col gap-1.5 pl-5 leading-relaxed text-text2">
          <li>{target.firstName} becomes the owner of {workspaceName}.</li>
          <li>You become an admin. You keep access to every board, but you can no longer transfer ownership or grant or remove the admin role.</li>
          <li>Only {target.firstName} can give ownership back.</li>
        </ul>
        <button type="button" role="checkbox" aria-checked={understood} onClick={() => setUnderstood(!understood)}
          className="flex items-start gap-2.5 text-left text-[13.5px] font-semibold">
          <CheckBox checked={understood} /><span>I understand that I will become an admin.</span>
        </button>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="danger" busy={busy} disabled={!understood} onClick={confirm}>Make {target.firstName} the owner</Button>
        </div>
      </div>
    </Dialog>
  );
}

export function OwnershipPanel() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const members = useWorkspaceStore((s) => s.members);
  const me = useAuthStore((s) => s.user?.id);
  const admins = members.filter((m) => m.role === 'admin' && m.id !== me);
  const [choice, setChoice] = useState('');
  const [confirming, setConfirming] = useState(false);
  const target = admins.find((a) => a.id === choice) ?? null;

  const done = async () => {
    const name = target.firstName;
    setConfirming(false);
    setChoice('');
    // My role and everyone's: the server's answer, so the page shows what I may do now.
    await useWorkspaceStore.getState().load();
    toast({ text: `${name} is now the owner. You're an admin.` });
  };

  return (
    <Panel aria-labelledby="settings-ownership" data-testid="settings-ownership">
      <Heading icon={Crown} id="settings-ownership">Ownership</Heading>
      <p className="mb-4 text-[13.5px] text-text2">You own this workspace. You can make one of its admins the owner; you then become an admin.</p>
      {admins.length ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex min-w-0 flex-1 flex-col gap-1.5 text-[13px] font-bold">
            New owner
            <select value={choice} onChange={(e) => setChoice(e.target.value)} className={inputClass}>
              <option value="">Choose an admin</option>
              {admins.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
          <Button variant="danger" disabled={!target} onClick={() => setConfirming(true)}>Transfer ownership</Button>
        </div>
      ) : (
        <p className="rounded-[18px] bg-sunken px-4 py-3 text-[13.5px] text-text2">
          Ownership can only go to an admin. <Link to="/members" className="font-semibold text-link">Make someone an admin on the Members page</Link> first.
        </p>
      )}
      {confirming && target && <TransferDialog target={target} workspaceName={workspace.name} onClose={() => setConfirming(false)} onDone={done} />}
    </Panel>
  );
}
