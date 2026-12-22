import { useRef, useState } from 'react';
import { z } from 'zod';
import { Button, Dialog, Field, inputClass } from '../../components/ui/index.jsx';
import { workspacesApi } from '../../services/api/workspaces.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert, useZodForm } from '../auth/parts.jsx';
import { email } from '../auth/schemas.js';

const ROLE_OPTIONS = [['member', 'Member'], ['admin', 'Admin'], ['viewer', 'Viewer']];
// Only the owner grants the admin role, by invitation too (the server answers 403 otherwise).
const invitableRoles = (role) => (role === 'owner' ? ['member', 'admin', 'viewer'] : ['member', 'viewer']);

// One address. "Invited" is shown only when the server created a new invitation and handed its
// email over; an address that already has a pending invitation is told so, and nothing is sent.
// `onInvited` runs after a new invitation, so a list of pending invitations can load again.
export default function InviteDialog({ onClose, onInvited }) {
  const myRole = useWorkspaceStore((s) => s.role);
  const roles = invitableRoles(myRole);
  const form = useZodForm(z.object({ email, role: z.enum(roles) }), { email: '', role: 'member' });
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  // A fast double Enter submits twice before the button re-renders as busy.
  const sending = useRef(false);
  const submit = form.handleSubmit(async (values) => {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    setNotice(null);
    try {
      const { invitations = [] } = await workspacesApi.invite([values]);
      const [result] = invitations;
      if (result?.status === 'invited') {
        toast({ text: `Invited ${result.email}` });
        onInvited?.();
        onClose();
      } else if (result?.status === 'already_invited') {
        setNotice(`${result.email} already has a pending invitation, so no new email was sent. You can send it again from Members.`);
      } else {
        setError("The invitation wasn't sent. Try again in a few minutes.");
      }
    } catch (err) {
      setError(err.message);
    } finally {
      sending.current = false;
    }
  });
  return (
    <Dialog title="Invite" onClose={onClose}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        {notice && <p role="status" className="rounded-[18px] bg-accent-tint px-3.5 py-3 text-[13px] text-warn">{notice}</p>}
        {form.input('email', 'Email', { type: 'email', 'data-autofocus': true })}
        <Field label="Role">{(aria) => <select {...aria} {...form.register('role')} className={inputClass}>{ROLE_OPTIONS.filter(([value]) => roles.includes(value)).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>}</Field>
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>{notice ? 'Close' : 'Cancel'}</Button><Button type="submit" busy={form.formState.isSubmitting} disabled={!form.formState.isValid || form.formState.isSubmitting}>Send invite</Button></div>
      </form>
    </Dialog>
  );
}
