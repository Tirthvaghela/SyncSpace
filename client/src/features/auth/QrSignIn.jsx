import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/index.jsx';
import { QrCodeScanLogin } from '../../components/ui/QrCodeScanLogin.jsx';
import { SOCKET_URL } from '../../lib/config.js';
import { authApi } from '../../services/api/auth.js';
import { useAuthStore } from '../../stores/authStore.js';
import { clock } from './parts.jsx';

// QR sign-in for this browser (server: src/services/auth/qrLogin.js). Shows a fresh code from the
// server, as a link to /qr on this site; someone signed in on another device scans it, checks
// this browser's details, picks the number shown here and approves. This browser then collects an
// ordinary sign-in with its own secret, which never leaves it.
//
// How it learns the answer: it asks the server every 2 seconds, and the "/qr-login" socket (real
// backend only) says when to ask at once, so a dropped socket, another instance or a Redis outage
// only delays it. Only the server's answer to that request changes what is shown; an event on its
// own never does. When the countdown here ends, it asks once more before saying the code expired:
// the phone may have approved in the last seconds, and the server keeps an approved code a little
// longer so it can still be collected. Leaving the page, closing or reloading the tab, or asking
// for a fresh code cancels the current one on the server.
// The password form inside is a full log-in (same store action, errors and lock as LoginPage).

const POLL_MS = 2000;
const DENIED = 'Sign-in was denied or cancelled on the other device · get a fresh code';

async function matrixFor(text) {
  const { default: QRCode } = await import('qrcode');
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
  // BitMatrix.get(row, col): row y, column x. The other way round draws the code mirrored.
  return Array.from({ length: modules.size }, (_, y) => Array.from({ length: modules.size }, (__, x) => Boolean(modules.get(y, x))));
}

const Logo = () => <span className="display text-[17px] leading-none text-accent">S</span>;

export default function QrSignIn({ className }) {
  const [attempt, setAttempt] = useState(null); // { token, secret, matchCode, expiresInSeconds, modules, id }
  const [status, setStatus] = useState('waiting');
  const [denied, setDenied] = useState(false);
  const [failed, setFailed] = useState(null);
  const [passwordPending, setPasswordPending] = useState(false);
  const [passwordError, setPasswordError] = useState(null);
  const navigate = useNavigate();
  const { state } = useLocation();
  const finished = useRef(false);
  const generation = useRef(0);
  const countdownEnded = useRef(null); // set while a code is live
  const onStatusChange = useCallback((next) => {
    if (next === 'expired' && countdownEnded.current) countdownEnded.current();
    else setStatus(next);
  }, []);

  const create = useCallback(async () => {
    const mine = ++generation.current;
    setFailed(null);
    setDenied(false);
    setStatus('waiting');
    try {
      const code = await authApi.qrCreate();
      const modules = await matrixFor(`${window.location.origin}/qr#t=${code.token}`);
      if (mine !== generation.current) { authApi.qrCancel(code.secret).catch(() => {}); return; }
      setAttempt({ ...code, modules, id: mine });
    } catch (error) {
      if (mine === generation.current) setFailed(error.status === 429 ? 'Too many new codes from this network. Wait a few minutes, or use your password.' : error.message);
    }
  }, []);

  useEffect(() => {
    create();
    return () => { generation.current += 1; };
  }, [create]);

  // While the code can still be used: listen and ask, and cancel it when it stops being shown.
  const live = attempt && !denied && status !== 'expired' && status !== 'confirmed';
  useEffect(() => {
    if (!live) return undefined;
    const { secret } = attempt;
    let stopped = false;
    let asking = false;
    let again = false; // asked while a request was on its way: ask once more after it
    let ended = false; // the countdown here ran out
    // `final`: asked after the countdown ran out, so the server's answer is the last word.
    const handle = async (data, final) => {
      if (stopped || finished.current) return;
      if (data.status === 'signed-in') {
        finished.current = true;
        stopped = true;
        setStatus('confirmed');
        await useAuthStore.getState().adopt(data); // GuestRoute then goes where the person was headed
      } else if (data.status === 'denied') setDenied(true);
      else if (data.status === 'expired' || final) setStatus('expired');
      else if (data.status === 'scanned') setStatus('scanned');
    };
    const ask = async () => {
      if (stopped) return;
      if (asking) { again = true; return; }
      asking = true;
      const final = ended;
      try {
        await handle(await authApi.qrClaim(secret), final);
      } catch {
        // The next check tries again; after the countdown there is nothing left to wait for.
        if (final && !stopped) setStatus('expired');
      } finally {
        asking = false;
      }
      if (again) { again = false; ask(); }
    };
    countdownEnded.current = () => { ended = true; ask(); };
    const timer = window.setInterval(ask, POLL_MS);
    const leave = () => authApi.qrCancelOnExit(secret);
    window.addEventListener('pagehide', leave);
    let socket = null;
    if (!__USE_MOCKS__) {
      import('socket.io-client').then(({ io }) => {
        if (stopped) return;
        socket = io(`${SOCKET_URL ?? ''}/qr-login`, { auth: { secret }, withCredentials: true, reconnectionAttempts: 5 });
        // Anything that happened while connecting (or disconnected) is not sent again: ask once.
        socket.on('connect', ask);
        socket.on('qr:status', ask);
      });
    }
    return () => {
      stopped = true;
      countdownEnded.current = null;
      window.clearInterval(timer);
      window.removeEventListener('pagehide', leave);
      socket?.disconnect();
      if (!finished.current) authApi.qrCancel(secret).catch(() => {});
    };
  }, [live, attempt]);

  const passwordSubmit = async (email, password) => {
    setPasswordError(null);
    setPasswordPending(true);
    try {
      await useAuthStore.getState().login({ email, password });
    } catch (err) {
      if (err.data?.unverified) navigate(`/verify?email=${encodeURIComponent(email)}`, { state });
      else if (err.status === 429) setPasswordError(`Too many attempts. Try again in ${clock(err.data?.retryAfter ?? 60)}.`);
      else setPasswordError(err.message);
    } finally {
      setPasswordPending(false);
    }
  };

  if (failed) {
    return (
      <div role="alert" className="flex flex-col items-start gap-3 rounded-[28px] border border-line bg-surface p-6">
        <p className="font-semibold">Couldn't get a sign-in code</p>
        <p className="text-sm text-muted">{failed}</p>
        <Button variant="soft" onClick={create}>Try again</Button>
      </div>
    );
  }
  const code = attempt?.matchCode;
  return (
    <QrCodeScanLogin
      className={className}
      appName="SyncSpace"
      logo={<Logo />}
      qrModules={attempt?.modules}
      codeId={attempt?.id}
      expiresInSeconds={attempt?.expiresInSeconds ?? 90}
      status={denied ? 'expired' : status}
      statusText={denied ? DENIED : undefined}
      onStatusChange={onStatusChange}
      onRefresh={create}
      deviceName="your other device"
      welcomeMessage="Signed in. Opening SyncSpace…"
      autoplay
      steps={['Open SyncSpace on your phone, signed in', 'Scan this code with its camera', code ? `Pick ${code} there and approve` : 'Pick the number shown here and approve']}
      codeHint={code && (
        <span data-testid="qr-match-code" className="flex items-center gap-2 rounded-full bg-primary-tint px-3.5 py-1.5 text-xs font-semibold text-primary-ink">
          On your phone, pick <span className="display text-[22px] leading-none">{code}</span>
        </span>
      )}
      onPasswordSubmit={passwordSubmit}
      passwordPending={passwordPending}
      passwordError={passwordError}
    />
  );
}
