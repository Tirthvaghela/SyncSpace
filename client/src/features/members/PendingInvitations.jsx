import { useState } from 'react';
import { Button, Dialog, ScreenState, Skeleton } from '../../components/ui/index.jsx';
import { shortDate } from '../../lib/dates.js';
import { newMutationId } from '../../lib/ids.js';
import { ROLE_LABELS } from '../../lib/memberRules.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert } from '../auth/parts.jsx';

// Statuses after which the list on screen may be out of date: load it again.
const STALE = [403, 404, 409];

function RevokeDialog({ invitation, busy, error, onConfirm, onClose }) {
  return (
    <Dialog title="Revoke invitation?" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <p className="leading-relaxed text-text2">The link sent to <b className="break-all text-ink">{invitation.email}</b> will stop working. You can invite them again later.</p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} disabled={busy} onClick={onConfirm}>Revoke invitation</Button>
        </div>
      </div>
    </Dialog>
  );
}

/**
 * The workspace's pending invitations (GET /workspace/invitations), for owners and admins, with
 * "Send again" (a new link; the old one stops working) and "Revoke" (after confirming). `resource`
 * is the useResource result for workspacesApi.invitations, so the page can reload it after an invite.
 */
export default function PendingInvitations({ resource }) {
  const { status, data, error: loadError, reload, setData } = resource;
  // Admin invitations are the owner's to send again or revoke (the server answers 403 otherwise).
  const myRole = useWorkspaceStore((s) => s.role);
  const mayManage = (invitation) => invitation.role !== 'admin' || myRole === 'owner';
  const [busy, setBusy] = useState({}); // invitation id -> true while a request runs
  const [error, setError] = useState(null);
  const [revoking, setRevoking] = useState(null);
  const [revokeError, setRevokeError] = useState(null);
  const invitations = data?.invitations ?? [];
  const change = (fn) => setData((d) => ({ ...d, invitations: fn(d?.invitations ?? []) }));

  const run = async (invitation, request) => {
    if (busy[invitation.id]) return;
    setBusy((b) => ({ ...b, [invitation.id]: true }));
    setError(null);
    try {
      await request();
    } catch (err) {
      if (STALE.includes(err.status)) reload();
      throw err;
    } finally {
      setBusy((b) => ({ ...b, [invitation.id]: false }));
    }
  };

  const resend = (invitation) => run(invitation, async () => {
    const { invitation: updated } = await workspacesApi.resendInvitation(invitation.id, newMutationId());
    change((list) => list.map((i) => (i.id === updated.id ? updated : i)));
    toast({ text: `Sent a new link to ${invitation.email}` });
  }).catch((err) => setError(`Couldn't send the invitation to ${invitation.email} again. ${err.message}`));

  const revoke = () => run(revoking, async () => {
    setRevokeError(null);
    await workspacesApi.revokeInvitation(revoking.id, newMutationId());
    change((list) => list.filter((i) => i.id !== revoking.id));
    toast({ text: `Revoked the invitation to ${revoking.email}` });
    setRevoking(null);
  }).catch((err) => setRevokeError(err.message));

  return (
    <section aria-labelledby="pending-invitations" className="flex flex-col gap-3 px-1 pb-4">
      <h2 id="pending-invitations" className="eyebrow">Pending invitations</h2>
      <ScreenState status={status} error={loadError} onRetry={reload} skeleton={<Skeleton className="h-16" />}>
        <FormAlert>{error}</FormAlert>
        {data && !invitations.length && <p className="text-[13px] text-muted">No pending invitations.</p>}
        {invitations.length > 0 && (
          <ul aria-label="Pending invitations" className="flex flex-col gap-2">
            {invitations.map((invitation) => {
              const working = Boolean(busy[invitation.id]);
              return (
                <li key={invitation.id} data-invitation-id={invitation.id} className="flex flex-wrap items-center gap-3 rounded-pane bg-surface p-4">
                  <div className="flex min-w-0 flex-1 basis-48 flex-col">
                    <span className="font-bold break-all">{invitation.email}</span>
                    <span className="text-[13px] text-muted">{ROLE_LABELS[invitation.role]} · expires {shortDate(invitation.expiresAt)}</span>
                  </div>
                  {mayManage(invitation) ? (
                    <>
                      <Button variant="soft" size="sm" busy={working && !revoking} disabled={working} onClick={() => resend(invitation)}>Send again</Button>
                      <Button variant="ghost" size="sm" disabled={working} onClick={() => { setRevokeError(null); setRevoking(invitation); }}>Revoke</Button>
                    </>
                  ) : <span className="text-[13px] text-muted">Only the owner can manage admin invitations</span>}
                </li>
              );
            })}
          </ul>
        )}
      </ScreenState>
      {revoking && <RevokeDialog invitation={revoking} busy={Boolean(busy[revoking.id])} error={revokeError} onConfirm={revoke} onClose={() => setRevoking(null)} />}
    </section>
  );
}
