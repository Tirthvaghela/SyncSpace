import { ArrowLeft, Mail, QrCode } from 'lucide-react';
import { lazy, Suspense, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../components/ui/index.jsx';
import { authApi } from '../../services/api/auth.js';
import { useAuthStore } from '../../stores/authStore.js';
import { Accent, AuthCard, AuthLayout, clock, FormAlert, glassInputClass, PasswordMeter, useCountdown, useZodForm } from './parts.jsx';
import { pendingQr } from './qrPending.js';
import { forgotSchema, loginSchema, signupSchema } from './schemas.js';

const textLink = 'font-bold text-link';
const glass = { fieldClass: glassInputClass };
const submitClass = 'mt-1 w-full rounded-2xl!';
// Loaded only when asked for, with the QR encoder it needs.
const QrSignIn = lazy(() => import('./QrSignIn.jsx'));

// "?with=qr" on /login: QR sign-in instead of the form (linkable; Back returns). Sign-up has no
// QR sign-in: it is for existing accounts only.
function useQrMode() {
  const [params, setParams] = useSearchParams();
  const { state } = useLocation(); // kept, so the invitation to return to survives the switch
  const on = params.get('with') === 'qr';
  const set = (next) => setParams((current) => {
    const copy = new URLSearchParams(current);
    if (next) copy.set('with', 'qr'); else copy.delete('with');
    return copy;
  }, { state });
  return [on, set];
}

// QR sign-in on the log-in page. The panel has its own password form.
function QrMode({ note, back, onBack }) {
  return (
    <div className="auth-rise flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <h1 className="display text-[clamp(40px,4.2vw,56px)] leading-[.9]">Sign in with a <Accent>QR code</Accent></h1>
        <p className="text-[15px] leading-relaxed text-muted">{note}</p>
      </div>
      <Suspense fallback={<div role="status" className="flex h-[446px] items-center justify-center rounded-[28px] border border-line bg-surface text-sm text-muted">Getting a sign-in code…</div>}>
        <QrSignIn />
      </Suspense>
      <button type="button" onClick={onBack} className="flex items-center justify-center gap-1.5 text-[13px] font-bold text-link"><ArrowLeft size={14} aria-hidden="true" />{back}</button>
    </div>
  );
}

const QrButton = ({ onClick, children }) => (
  <Button variant="surface" size="lg" onClick={onClick} className="w-full rounded-2xl! border border-line">
    <QrCode size={18} aria-hidden="true" />{children}
  </Button>
);
const Or = () => (
  <div aria-hidden="true" className="flex items-center gap-3 text-[12px] font-semibold text-muted"><span className="h-px flex-1 bg-line" />or<span className="h-px flex-1 bg-line" /></div>
);

export function LoginPage() {
  const form = useZodForm(loginSchema, { email: '', password: '' }, glass);
  const [error, setError] = useState(null);
  const [locked, setLocked] = useCountdown();
  const notice = useAuthStore((s) => s.notice);
  const navigate = useNavigate();
  const { state } = useLocation(); // { from }: where to go back to, kept through sign-up
  const [qrMode, setQr] = useQrMode();
  // This phone is approving a QR sign-in shown on a computer (QrApprovePage.jsx): say why it is
  // here, and offer no QR code of its own (that would only show another code on the phone).
  const approving = Boolean(state?.qr || pendingQr({ fresh: true }));
  const qr = qrMode && !approving;

  const submit = form.handleSubmit(async (values) => {
    setError(null);
    try {
      await useAuthStore.getState().login(values);
    } catch (err) {
      if (err.data?.unverified) navigate(`/verify?email=${encodeURIComponent(values.email)}`, { state });
      else if (err.status === 429) setLocked(err.data?.retryAfter ?? 60);
      else setError(err.message);
    }
  });
  const { isValid, isSubmitting } = form.formState;
  if (qr) {
    return (
      <AuthLayout>
        <QrMode note="Scan this code with your phone where you're already signed in to SyncSpace, then approve there." back="Back to email and password" onBack={() => setQr(false)} />
      </AuthLayout>
    );
  }
  return (
    <AuthLayout>
      <AuthCard title={<>Welcome <Accent>back</Accent></>} subtitle={approving ? 'Log in here, then pick the number shown on the computer.' : 'Log in to see what your team changed while you were away.'}>
        {approving && <p role="status" data-testid="qr-approve-note" className="rounded-[18px] bg-primary-tint px-3.5 py-3 text-[13px] font-semibold text-ink">Sign in on your phone to approve this computer login.</p>}
        {notice && !error && !locked && <p role="status" className="rounded-[18px] bg-accent-tint px-3.5 py-3 text-[13px] text-warn">{notice}</p>}
        <FormAlert>{locked ? `Too many attempts. Try again in ${clock(locked)}.` : error}</FormAlert>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3.5">
          {form.input('email', 'Email', { type: 'email', autoComplete: 'email' })}
          {form.input('password', 'Password', { type: 'password', autoComplete: 'current-password' }, { action: <Link to="/forgot" state={state} className="font-semibold text-link">Forgot?</Link> })}
          <Button type="submit" size="lg" className={submitClass} busy={isSubmitting} disabled={!isValid || locked > 0}>Log in</Button>
        </form>
        {!approving && <><Or /><QrButton onClick={() => setQr(true)}>Sign in with a QR code</QrButton></>}
        <p className="text-center text-[13px] text-muted">New here? <Link to="/signup" state={state} className={textLink}>Create an account</Link></p>
      </AuthCard>
    </AuthLayout>
  );
}

export function SignupPage() {
  const { state } = useLocation();
  // From an invitation: its address, as a starting value only (the server checks the invitation).
  const form = useZodForm(signupSchema, { name: '', email: typeof state?.email === 'string' ? state.email : '', password: '' }, glass);
  const [error, setError] = useState(null);
  const navigate = useNavigate();
  const submit = form.handleSubmit(async (values) => {
    setError(null);
    try {
      const { email } = await authApi.signup(values);
      navigate(`/verify?email=${encodeURIComponent(email)}`, { state });
    } catch (err) {
      setError(err.message);
    }
  });
  const { isValid, isSubmitting } = form.formState;
  return (
    <AuthLayout>
      <AuthCard title={<>Create your <Accent>account</Accent></>} subtitle="Your name is how teammates see you on cards, notes and live cursors.">
        <FormAlert>{error}</FormAlert>
        <form onSubmit={submit} noValidate className="flex flex-col gap-3.5">
          {form.input('name', 'Full name', { autoComplete: 'name' })}
          {form.input('email', 'Work email', { type: 'email', autoComplete: 'email' })}
          {form.input('password', 'Password', { type: 'password', autoComplete: 'new-password' })}
          <PasswordMeter value={form.watch('password')} />
          <Button type="submit" size="lg" className={submitClass} busy={isSubmitting} disabled={!isValid}>Create account</Button>
        </form>
        <p className="text-center text-[13px] text-muted">Have an account? <Link to="/login" state={state} className={textLink}>Log in</Link></p>
      </AuthCard>
    </AuthLayout>
  );
}

export function ForgotPage() {
  const form = useZodForm(forgotSchema, { email: '' }, glass);
  const [sentTo, setSentTo] = useState(null);
  const [error, setError] = useState(null);
  const [wait, setWait] = useCountdown();
  const send = async (address) => {
    setError(null);
    try {
      await authApi.forgot(address);
      setSentTo(address);
      setWait(60);
    } catch (err) {
      setError(err.message);
    }
  };
  const { isValid, isSubmitting } = form.formState;
  return (
    <AuthLayout>
      {sentTo ? (
        <AuthCard title="Check your email" icon={Mail}>
          <FormAlert>{error}</FormAlert>
          <p className="leading-relaxed text-text2">If an account exists for <b className="text-ink">{sentTo}</b>, check its inbox for a reset link. Reset links work for 60 minutes.</p>
          <p className="text-[13px] leading-relaxed text-text3">Emails can take a few minutes. If no new one arrives, use the latest one you already have: earlier links keep working until they expire or the password is reset.</p>
          <Link to="/login" className="flex h-[50px] items-center justify-center rounded-full bg-sunken text-[15px] font-semibold">Back to log in</Link>
          <Button variant="ghost" disabled={wait > 0} onClick={() => send(sentTo)}>{wait ? `Resend in ${clock(wait)}` : 'Resend'}</Button>
        </AuthCard>
      ) : (
        <AuthCard title="Forgot password" subtitle="Enter your account email and we will send a link to choose a new password.">
          <FormAlert>{error}</FormAlert>
          <form onSubmit={form.handleSubmit(({ email }) => send(email))} noValidate className="flex flex-col gap-3.5">
            {form.input('email', 'Email', { type: 'email', autoComplete: 'email' })}
            <Button type="submit" size="lg" className={submitClass} busy={isSubmitting} disabled={!isValid}>Send reset link</Button>
          </form>
          <Link to="/login" className="text-center text-[13px] font-bold text-link">Back to log in</Link>
        </AuthCard>
      )}
    </AuthLayout>
  );
}
