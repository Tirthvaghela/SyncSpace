import { Check, CheckCircle, Clock, Mail, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Avatar, Button, cx, Field, inputClass, ScreenState, Skeleton } from '../../components/ui/index.jsx';
import { roleCan } from '../../lib/permissions.js';
import { shortDate } from '../../lib/dates.js';
import { forgetInvite, pendingInvite, rememberInvite } from '../../lib/pendingInvite.js';
import { useResource } from '../../lib/useResource.js';
import { authApi } from '../../services/api/auth.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { AuthCard, clock, FormAlert, PasswordMeter, useCountdown, useZodForm } from './parts.jsx';
import { email as emailRule, resetSchema } from './schemas.js';

const Center = ({ children }) => <main className="flex min-h-dvh items-center justify-center p-4">{children}</main>;

// Mock links carry "verify-<email>", or "verify-<email>~2" and so on for later ones
// (src/mocks/handlers/auth.js). Real links carry only a random token, which never contains "@", so
// it can never be mistaken for an address.
const MOCK_TOKEN = /^verify-([^\s@]+@[^\s@~]+)(?:~\d+)?$/;
const addressFrom = (params) => params.get('email') ?? MOCK_TOKEN.exec(params.get('token') ?? '')?.[1] ?? null;

// Asks for another verification email. Without a known address it asks for one first, and
// nothing is sent until it is a valid email address.
function ResendLink({ address, label, variant, onSent }) {
  const [typed, setTyped] = useState('');
  const [fieldError, setFieldError] = useState(null);
  const [problem, setProblem] = useState(null);
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useCountdown();

  const send = async (event) => {
    event.preventDefault();
    setProblem(null);
    const checked = emailRule.safeParse(address ?? typed);
    if (!checked.success) {
      const message = checked.error.issues[0].message;
      if (address) setProblem(message);
      else setFieldError(message);
      return;
    }
    setBusy(true);
    try {
      await authApi.resendVerification(checked.data);
      setWait(60);
      onSent?.();
    } catch (err) {
      setProblem(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={send} noValidate className="flex flex-col gap-3.5">
      <FormAlert>{problem}</FormAlert>
      {!address && (
        <Field label="Your email" error={fieldError} hint={fieldError ? null : 'We will send a new link to this address.'}>
          {(aria) => <input {...aria} type="email" autoComplete="email" value={typed} onChange={(e) => { setTyped(e.target.value); setFieldError(null); }} className={inputClass} />}
        </Field>
      )}
      <Button type="submit" variant={variant} busy={busy} disabled={wait > 0}>{wait ? `Resend in ${clock(wait)}` : label}</Button>
      {wait > 0 && <p role="status" className="text-[13px] leading-relaxed text-text3">If that account still needs verifying, a new link is on its way. Emails can take a few minutes; if none arrives, use the latest one you received.</p>}
    </form>
  );
}

// /verify?email=… waits for the link; /verify?token=… is the link. Opening the link verifies
// nothing: the person chooses a password there, and the link and the password are sent together
// (POST /auth/verify { token, password }). The server checks the password before it spends the
// link, so after a 400 the same link can be tried again; a 410 means it can't be used any more.
export function VerifyPage() {
  const [params] = useSearchParams();
  const token = params.get('token');
  const address = addressFrom(params);
  const [state, setState] = useState(token ? 'choose' : 'pending');
  const [error, setError] = useState(null);
  const [resent, setResent] = useState(false);
  const navigate = useNavigate();
  const sending = useRef(false);
  const [invite] = useState(pendingInvite);
  const form = useZodForm(resetSchema, { password: '', confirm: '' });

  const submit = form.handleSubmit(async ({ password }) => {
    if (sending.current) return; // one request at a time, even with Enter pressed twice
    sending.current = true;
    setError(null);
    try {
      await useAuthStore.getState().verify(token, password);
      setState('success');
    } catch (err) {
      setError(err.message);
      if (err.status === 410) setState('expired');
    } finally {
      sending.current = false;
    }
  });

  if (state === 'success') {
    return (
      <Center>
        <AuthCard title="Email verified" icon={CheckCircle}>
          <p className="leading-relaxed text-text2">{invite ? "You're set. Continue to the invitation you opened before signing up." : "You're set. Next, create a workspace or open the one you were invited to."}</p>
          <Button onClick={() => navigate(invite ?? '/home')}>{invite ? 'Continue to your invitation' : 'Continue'}</Button>
        </AuthCard>
      </Center>
    );
  }
  if (state === 'expired') {
    return <Center><AuthCard title="Link expired" icon={Clock}><FormAlert>{resent ? null : error}</FormAlert><p className="leading-relaxed text-text2">Verification links work for 24 hours. Send a new one; earlier links you received keep working until they expire or your email is verified.</p><ResendLink address={address} label="Send a new link" variant="ink" onSent={() => setResent(true)} /></AuthCard></Center>;
  }
  if (state === 'choose') {
    return (
      <Center>
        <AuthCard title="Choose a password" icon={Mail}>
          <p className="leading-relaxed text-text2">Choose a password to finish verifying your email. You'll use it to log in.</p>
          <FormAlert>{error}</FormAlert>
          <form onSubmit={submit} noValidate className="flex flex-col gap-3.5">
            {form.input('password', 'Password', { type: 'password', autoComplete: 'new-password' })}
            <PasswordMeter value={form.watch('password')} />
            {form.input('confirm', 'Confirm', { type: 'password', autoComplete: 'new-password' })}
            <Button type="submit" size="lg" busy={form.formState.isSubmitting} disabled={!form.formState.isValid}>Verify email</Button>
          </form>
        </AuthCard>
      </Center>
    );
  }
  return (
    <Center>
      <AuthCard title="Verify your email" icon={Mail}>
        <p className="leading-relaxed text-text2">Check {address ?? 'your inbox'} for a verification link, and open it on this device to finish.</p>
        <ResendLink address={address} label="Resend email" variant="soft" />
      </AuthCard>
    </Center>
  );
}

export function ResetPage() {
  const { token } = useParams();
  const form = useZodForm(resetSchema, { password: '', confirm: '' });
  const [error, setError] = useState(null);
  const [done, setDone] = useState(false);
  const submit = form.handleSubmit(async ({ password }) => {
    setError(null);
    try {
      await authApi.resetPassword(token, password);
      setDone(true);
    } catch (err) {
      setError(err);
    }
  });
  if (done) return <Center><AuthCard title="Password updated" icon={CheckCircle}><Link to="/login" className="font-bold text-link">Log in</Link></AuthCard></Center>;
  if (error?.status === 410) return <Center><AuthCard title="Link expired" icon={Clock}><p className="text-text2">{error.message}</p><Link to="/forgot" className="font-bold text-link">Send a new link</Link></AuthCard></Center>;
  return (
    <Center>
      <AuthCard title="New password">
        <FormAlert>{error?.message}</FormAlert>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3.5">
          {form.input('password', 'Password', { type: 'password', autoComplete: 'new-password' })}
          <PasswordMeter value={form.watch('password')} />
          {form.input('confirm', 'Confirm', { type: 'password', autoComplete: 'new-password' })}
          <Button type="submit" size="lg" busy={form.formState.isSubmitting} disabled={!form.formState.isValid}>Update password</Button>
        </form>
        <p className="font-mono text-[11px] text-muted">OTHER SESSIONS WILL BE SIGNED OUT</p>
      </AuthCard>
    </Center>
  );
}

const ABILITIES = [['card:edit', 'Create and edit boards, cards and notes'], ['comment:create', 'Comment, mention people, upload files'], ['workspace:invite', 'Invite people or change settings']];

export function InvitePage() {
  const { token } = useParams();
  const { status: auth, logout } = useAuthStore();
  const navigate = useNavigate();
  // A link that is no longer valid is not offered again after sign-up.
  const { status, data, error, reload } = useResource(() => authApi.getInvite(token).catch((err) => {
    if (err.status === 404) forgetInvite();
    throw err;
  }), [token]);
  const here = `/invite/${token}`;
  const [busy, setBusy] = useState(null);
  const [problem, setProblem] = useState(null);
  const [declined, setDeclined] = useState(false);
  // Kept in this browser too, so it survives sign-up and the verification link.
  const toLogin = () => { rememberInvite(here); navigate('/login', { state: { from: here } }); };
  const toSignup = () => { rememberInvite(here); navigate('/signup', { state: { from: here, email: data?.email } }); };

  const act = async (kind) => {
    if (kind === 'accept' && auth !== 'in') return toLogin();
    setBusy(kind);
    setProblem(null);
    try {
      if (kind === 'accept') {
        await authApi.acceptInvite(token);
        forgetInvite();
        await useWorkspaceStore.getState().load();
        navigate('/home');
      } else {
        await authApi.declineInvite(token);
        forgetInvite();
        setDeclined(true);
      }
    } catch (err) {
      setProblem(err.message);
    }
    setBusy(null);
    return undefined;
  };
  const switchAccount = async () => {
    setProblem(null);
    if (auth === 'in' && !(await logout())) setProblem("Couldn't log out. Check your connection and try again.");
    else toLogin();
  };

  if (declined) return <Center><AuthCard title="Invitation declined"><p className="text-text2">You can close this page.</p></AuthCard></Center>;
  return (
    <Center>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<Skeleton className="h-[480px] w-[min(520px,90vw)]" />}>
        {data && (
          <div className="flex w-full max-w-[520px] flex-col gap-[22px] rounded-[36px] bg-surface p-6 sm:p-9">
            <div className="flex items-center gap-4">
              <span className="display flex size-[72px] shrink-0 items-center justify-center rounded-panel bg-panel text-[30px] text-accent">{data.workspace.badge}</span>
              <div className="flex flex-col gap-1"><span className="eyebrow text-[11px]">You're invited to</span><h1 className="display text-[52px]">{data.workspace.name.split(' · ')[0]}</h1></div>
            </div>
            <div className="flex flex-wrap items-center gap-3 rounded-[22px] bg-soft px-4 py-3.5">
              <Avatar user={data.inviter} size={38} /><span className="flex-1"><b>{data.inviter.name}</b> invited <b className="break-all">{data.email}</b> to join as</span>
              <span className="rounded-full bg-primary-tint px-3 text-[13px] leading-[30px] font-bold text-primary-ink capitalize">{data.role}</span>
            </div>
            <ul className="flex flex-col gap-2.5">
              {ABILITIES.map(([action, label]) => {
                const ok = roleCan(data.role, action);
                return <li key={action} className={cx('flex items-center gap-2.5 font-semibold', !ok && 'text-muted')}><span className={cx('flex size-[26px] items-center justify-center rounded-full', ok ? 'bg-solid text-on-primary' : 'bg-line')}>{ok ? <Check size={13} strokeWidth={3} /> : <X size={13} />}</span><span className="sr-only">{ok ? 'Allowed:' : 'Not allowed:'}</span>{label}</li>;
              })}
            </ul>
            <FormAlert>{problem}</FormAlert>
            <div className="flex gap-2"><Button size="lg" className="flex-1" busy={busy === 'accept'} disabled={Boolean(busy)} onClick={() => act('accept')}>Accept and join</Button><Button size="lg" variant="soft" busy={busy === 'decline'} disabled={Boolean(busy)} onClick={() => act('decline')}>Decline</Button></div>
            {auth !== 'in' && <p className="text-center text-[13px] text-muted">No account yet? <button type="button" onClick={toSignup} className="min-h-11 font-bold text-link">Create one with {data.email}</button></p>}
            <p className="text-center text-[13px] text-muted">Not you? <button type="button" onClick={switchAccount} className="min-h-11 font-bold text-link">Use another account</button> · expires {shortDate(data.expiresAt)}</p>
          </div>
        )}
      </ScreenState>
    </Center>
  );
}
