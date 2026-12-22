import { KeyRound, LogOut, MonitorSmartphone, UserRound } from 'lucide-react';
import { useState } from 'react';
import { Avatar, Button, Dialog, Panel, ScreenState, SectionTitle } from '../../components/ui/index.jsx';
import { stamp } from '../../lib/dates.js';
import { useResource } from '../../lib/useResource.js';
import { authApi } from '../../services/api/auth.js';
import { useAuthStore } from '../../stores/authStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert, PasswordMeter, useZodForm } from '../auth/parts.jsx';
import { passwordChangeSchema, profileSchema } from '../auth/schemas.js';

// Personal settings, for every role: the person's own name, password and sign-ins. Every request
// is about the signed-in person; the server takes them from the session, never from the request.

const ROLE_NAMES = { owner: 'Owner', admin: 'Admin', member: 'Member', viewer: 'Viewer' };

export function Heading({ icon: Icon, children, id }) {
  return (
    <div className="mb-4 flex items-center gap-3">
      <span aria-hidden="true" className="flex size-10 shrink-0 items-center justify-center rounded-[14px] bg-primary-tint text-primary"><Icon size={18} /></span>
      <SectionTitle as="h3" id={id}>{children}</SectionTitle>
    </div>
  );
}

export function ProfilePanel() {
  const user = useAuthStore((s) => s.user);
  const role = useWorkspaceStore((s) => s.role);
  const workspace = useWorkspaceStore((s) => s.workspace);
  const form = useZodForm(profileSchema, { name: user.name });
  const [error, setError] = useState(null);
  const name = form.watch('name');
  const unchanged = name.trim().replace(/\s+/g, ' ') === user.name;
  const save = form.handleSubmit(async (values) => {
    setError(null);
    try {
      const updated = await authApi.updateProfile(values.name);
      useAuthStore.getState().setUser(updated);
      // The members list shows it at once here; the others get workspace:member-updated.
      if (role) useWorkspaceStore.getState().putMember({ ...updated, role }, updated.id);
      form.reset({ name: updated.name });
      toast({ text: 'Name saved.' });
    } catch (err) {
      setError(err.message);
    }
  });
  return (
    <Panel aria-labelledby="settings-profile" data-testid="settings-profile">
      <Heading icon={UserRound} id="settings-profile">Profile</Heading>
      <form onSubmit={save} noValidate className="flex flex-col gap-4">
        <div className="flex items-center gap-3.5">
          <Avatar user={user} size={52} />
          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[13.5px]">
            <dt className="text-muted">Email</dt><dd className="truncate font-semibold" title={user.email}>{user.email}</dd>
            {role && <><dt className="text-muted">Role</dt><dd className="font-semibold">{ROLE_NAMES[role]}{workspace && <span className="font-normal text-muted"> in {workspace.name}</span>}</dd></>}
          </dl>
        </div>
        <FormAlert>{error}</FormAlert>
        {form.input('name', 'Name', { autoComplete: 'name', maxLength: 80 }, { hint: 'Shown to your team on cards, comments and notes.' })}
        <div className="flex justify-end">
          <Button type="submit" busy={form.formState.isSubmitting} disabled={unchanged}>Save name</Button>
        </div>
      </form>
    </Panel>
  );
}

export function PasswordPanel({ onChanged }) {
  const form = useZodForm(passwordChangeSchema, { current: '', password: '', confirm: '' });
  const [error, setError] = useState(null);
  const submit = form.handleSubmit(async ({ current, password }) => {
    setError(null);
    try {
      const { endedSessions } = await authApi.changePassword(current, password);
      form.reset({ current: '', password: '', confirm: '' });
      toast({ text: endedSessions ? `Password changed. ${endedSessions} other ${endedSessions === 1 ? 'session was' : 'sessions were'} signed out.` : 'Password changed.' });
      onChanged?.();
    } catch (err) {
      setError(err.message);
    }
  });
  return (
    <Panel aria-labelledby="settings-password" data-testid="settings-password">
      <Heading icon={KeyRound} id="settings-password">Password</Heading>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <p className="text-[13.5px] text-text2">Changing it signs you out everywhere else. You stay signed in here.</p>
        <FormAlert>{error}</FormAlert>
        {form.input('current', 'Current password', { type: 'password', autoComplete: 'current-password' })}
        {form.input('password', 'New password', { type: 'password', autoComplete: 'new-password' })}
        <PasswordMeter value={form.watch('password')} />
        {form.input('confirm', 'Confirm new password', { type: 'password', autoComplete: 'new-password' })}
        <div className="flex justify-end">
          <Button type="submit" busy={form.formState.isSubmitting}>Change password</Button>
        </div>
      </form>
    </Panel>
  );
}

function EndOthersDialog({ count, busy, error, onConfirm, onClose }) {
  return (
    <Dialog title="Sign out other sessions?" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <p className="leading-relaxed text-text2">
          {count === 1 ? 'Your other session' : `Your ${count} other sessions`} will be signed out at once, including any open tabs there. You stay signed in here.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" busy={busy} onClick={onConfirm}>Sign out {count === 1 ? 'session' : `${count} sessions`}</Button>
        </div>
      </div>
    </Dialog>
  );
}

// `version` changes when something else (a password change) ended sessions: list them again.
export function SessionsPanel({ version }) {
  const { status, data, error, reload } = useResource(authApi.sessions, [version]);
  const [busy, setBusy] = useState(null); // a session id, or 'others'
  const [confirming, setConfirming] = useState(false);
  const [dialogError, setDialogError] = useState(null);
  const sessions = data?.sessions ?? [];
  const others = sessions.filter((s) => !s.current);

  const end = async (session) => {
    setBusy(session.id);
    try {
      await authApi.endSession(session.id);
      toast({ text: 'Session signed out.' });
    } catch (err) {
      toast({ err: true, text: err.message });
    }
    setBusy(null);
    reload();
  };
  const endOthers = async () => {
    setBusy('others');
    setDialogError(null);
    try {
      const { endedSessions } = await authApi.endOtherSessions();
      setConfirming(false);
      toast({ text: endedSessions ? `Signed out of ${endedSessions} other ${endedSessions === 1 ? 'session' : 'sessions'}.` : 'There were no other sessions.' });
      reload();
    } catch (err) {
      setDialogError(err.message);
    }
    setBusy(null);
  };

  return (
    <Panel aria-labelledby="settings-sessions" data-testid="settings-sessions">
      <Heading icon={MonitorSmartphone} id="settings-sessions">Sessions</Heading>
      <p className="mb-3 text-[13.5px] text-text2">Where you're signed in. Times show when each session signed in and when it last renewed its sign-in.</p>
      <ScreenState status={status} error={error} onRetry={reload}>
        <ul aria-label="Active sessions" className="flex flex-col gap-2">
          {sessions.map((s) => (
            <li key={s.id} data-testid="session" data-current={s.current || undefined}
              className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[18px] bg-sunken px-4 py-3">
              <div className="min-w-0 flex-1 text-[13.5px]">
                <div className="flex items-center gap-2 font-bold">
                  {s.current ? 'This session' : 'Another session'}
                  {s.current && <span className="rounded-full bg-primary-tint px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wider text-primary-ink">CURRENT</span>}
                </div>
                <div className="text-muted">Signed in {stamp(s.signedInAt)} · Last active {stamp(s.lastActiveAt)}</div>
              </div>
              {!s.current && (
                <Button variant="surface" size="sm" busy={busy === s.id} disabled={Boolean(busy)} onClick={() => end(s)} aria-label={`Sign out the session signed in ${stamp(s.signedInAt)}`}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-[13px] text-muted">{others.length ? `${others.length} other ${others.length === 1 ? 'session' : 'sessions'}` : "You're only signed in here."}</span>
          {others.length > 0 && <Button variant="soft" onClick={() => { setDialogError(null); setConfirming(true); }} disabled={Boolean(busy)}><LogOut size={15} aria-hidden="true" />Sign out other sessions</Button>}
        </div>
      </ScreenState>
      {confirming && <EndOthersDialog count={others.length} busy={busy === 'others'} error={dialogError} onConfirm={endOthers} onClose={() => setConfirming(false)} />}
    </Panel>
  );
}
