import { CheckCircle2, Monitor, ShieldAlert, XCircle } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { Button, Spinner } from '../../components/ui/index.jsx';
import { stamp } from '../../lib/dates.js';
import { authApi } from '../../services/api/auth.js';
import { useAuthStore } from '../../stores/authStore.js';
import { AuthCard, AuthLayout } from './parts.jsx';

// /qr#t=<token>: what a phone opens after scanning a QR sign-in code (features/auth/QrSignIn.jsx;
// server: src/services/auth/qrLogin.js). Signed in and verified, the person sees which browser is
// asking, then picks the number that browser shows to approve, or denies it. Scanning alone signs
// no one in. The token comes in the URL fragment, which never reaches a server; it is moved to
// this tab's sessionStorage at once (so it survives logging in first) and removed from the URL.

const KEY = 'syncspace.qr.token';

function takeToken() {
  const fromHash = new URLSearchParams(window.location.hash.slice(1)).get('t');
  if (fromHash) {
    sessionStorage.setItem(KEY, fromHash);
    window.history.replaceState(window.history.state, '', window.location.pathname);
  }
  return sessionStorage.getItem(KEY);
}

const Row = ({ label, children }) => (
  <div className="flex justify-between gap-4 py-2 text-sm"><dt className="text-muted">{label}</dt><dd className="text-right font-semibold">{children}</dd></div>
);

export default function QrApprovePage() {
  const [token] = useState(takeToken);
  const status = useAuthStore((s) => s.status);
  const user = useAuthStore((s) => s.user);
  const [phase, setPhase] = useState('loading'); // loading | ask | approved | denied | error
  const [details, setDetails] = useState(null);
  const [message, setMessage] = useState(null);
  const [busy, setBusy] = useState(null); // the number being sent, or 'deny'

  useEffect(() => {
    if (status !== 'in' || !token) return;
    let cancelled = false;
    authApi.qrScan(token).then((data) => {
      if (cancelled) return;
      setDetails(data);
      setPhase('ask');
    }).catch((error) => {
      if (cancelled) return;
      sessionStorage.removeItem(KEY);
      setMessage(error.message);
      setPhase('error');
    });
    return () => { cancelled = true; };
  }, [status, token]);

  const finish = (next) => { sessionStorage.removeItem(KEY); setPhase(next); };
  const approve = async (code) => {
    setBusy(code);
    setMessage(null);
    try {
      await authApi.qrApprove(token, code);
      finish('approved');
    } catch (error) {
      if (error.status === 400) setMessage(error.message);
      else { setMessage(error.message); finish('error'); }
    } finally {
      setBusy(null);
    }
  };
  const deny = async () => {
    setBusy('deny');
    try { await authApi.qrDeny(token); } catch { /* already gone: nothing to deny */ }
    setBusy(null);
    finish('denied');
  };

  if (status === 'out') return <Navigate to="/login" replace state={{ from: '/qr' }} />;
  let body;
  if (!token) {
    body = <AuthCard title="No sign-in code" icon={ShieldAlert} subtitle="Scan the QR code shown on the computer you want to sign in on." />;
  } else if (status !== 'in' || phase === 'loading') {
    body = <p role="status" className="flex items-center justify-center gap-3 text-muted"><Spinner />Checking the sign-in code</p>;
  } else if (phase === 'error') {
    body = (
      <AuthCard title="Can't use this code" icon={ShieldAlert} subtitle={message}>
        <Link to="/home" className="text-center text-[13px] font-bold text-link">Go to SyncSpace</Link>
      </AuthCard>
    );
  } else if (phase === 'approved') {
    body = (
      <AuthCard title="Approved" icon={CheckCircle2} subtitle={`${details.device} is signing in to SyncSpace as you now. You can close this page.`}>
        <Link to="/home" className="text-center text-[13px] font-bold text-link">Go to SyncSpace</Link>
      </AuthCard>
    );
  } else if (phase === 'denied') {
    body = (
      <AuthCard title="Sign-in denied" icon={XCircle} subtitle="Nothing was signed in. If you didn't ask for this, someone may have shown you their code; you can ignore it.">
        <Link to="/home" className="text-center text-[13px] font-bold text-link">Go to SyncSpace</Link>
      </AuthCard>
    );
  } else {
    body = (
      <AuthCard title="Sign in on another device?" icon={Monitor} subtitle={`It will be signed in as ${user.name} (${user.email}). Only approve if you're at that computer right now.`}>
        <dl className="divide-y divide-line rounded-2xl border border-line bg-soft px-4" data-testid="qr-request">
          <Row label="Device">{details.device}</Row>
          {details.ip && <Row label="Network address">{details.ip}</Row>}
          <Row label="Asked at">{stamp(details.requestedAt)}</Row>
        </dl>
        <div className="flex flex-col gap-2.5">
          <p id="qr-pick" className="text-sm font-semibold">Pick the number shown on that computer</p>
          <div role="group" aria-labelledby="qr-pick" className="grid grid-cols-3 gap-2.5">
            {details.choices.map((choice) => (
              <button key={choice} type="button" disabled={busy !== null} onClick={() => approve(choice)}
                className="display flex h-16 items-center justify-center rounded-2xl border border-line bg-surface text-[34px] text-ink hover:border-primary hover:bg-primary-tint disabled:opacity-50">
                {busy === choice ? <Spinner /> : choice}
              </button>
            ))}
          </div>
          {message && <p role="alert" className="text-[13px] font-semibold text-danger-ink">{message}</p>}
        </div>
        <Button variant="danger" size="lg" className="w-full rounded-2xl!" busy={busy === 'deny'} disabled={busy !== null} onClick={deny}>Deny, this wasn't me</Button>
      </AuthCard>
    );
  }
  return <AuthLayout>{body}</AuthLayout>;
}
