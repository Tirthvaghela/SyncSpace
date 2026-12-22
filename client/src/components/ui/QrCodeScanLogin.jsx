import { useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, KeyRound, Monitor, RefreshCw, ScanLine, ShieldCheck, Smartphone } from 'lucide-react';

// A QR sign-in panel: the code with its countdown and scan state, how-to steps, and a password
// form as the fallback. UI only: creating codes, their expiry and signing in belong to the host
// (in SyncSpace: features/auth/QrSignIn.jsx). Adapted from the community component
// "qr-code-scan-login" (21st.dev): JavaScript, SyncSpace's colour tokens, and two additions,
// `codeHint` (shown under the code; SyncSpace shows the number to pick on the phone) and
// `statusText` (replaces the status line, e.g. for a denied sign-in).
//
// Props: qrSrc (image) or qrModules (square boolean matrix without quiet zone; four modules of
// quiet zone are added here), status ('waiting' | 'scanned' | 'confirmed' | 'expired', controlled)
// or defaultStatus, onStatusChange, onRefresh, expiresInSeconds, codeId (change it when a new
// session keeps the same image), deviceName, onUsePassword, onPasswordSubmit(email, password),
// passwordOpen / defaultPasswordOpen / onPasswordOpenChange, passwordPending, passwordError,
// appName, logo, steps, welcomeMessage, className, autoplay (decorative scan line only).

const DEFAULT_STEPS = ['Open the app on your phone', 'Scan the code with its camera', 'Confirm to sign in here'];
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';
const MOTION = `
@keyframes qr-login-scan { 0%,100% { transform:translateY(12px) } 50% { transform:translateY(182px) } }
@keyframes qr-login-phone { 0%,100% { transform:rotate(0deg) } 20%,60% { transform:rotate(-10deg) } 40%,80% { transform:rotate(10deg) } }
@keyframes qr-login-stamp { from { opacity:0; transform:scale(.75) rotate(-12deg) } to { opacity:1; transform:scale(1) rotate(0deg) } }
@keyframes qr-login-slide { from { opacity:0; transform:translateX(24px) } to { opacity:1; transform:translateX(0) } }
[data-slot="qr-code-scan-login"] { container:qr-login / inline-size; }
[data-slot="qr-code-scan-login"] [data-layout] { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:20px; min-height:446px; }
[data-slot="qr-code-scan-login"] [data-guidance] { width:100%; min-width:0; }
[data-slot="qr-code-scan-login"] [data-heading-break], [data-slot="qr-code-scan-login"] [data-eyebrow] { display:none; }
[data-slot="qr-code-scan-login"][data-password-open="true"] [data-code-column] { display:none; }
[data-slot="qr-code-scan-login"] [data-scan-line] { animation:qr-login-scan 2.2s ease-in-out infinite; }
[data-slot="qr-code-scan-login"] [data-phone] { animation:qr-login-phone .6s ease-in-out 2; }
[data-slot="qr-code-scan-login"] [data-stamp] { animation:qr-login-stamp .42s cubic-bezier(.2,.8,.2,1) both; }
[data-slot="qr-code-scan-login"] [data-password-form] { animation:qr-login-slide .32s ease-out both; }
@container qr-login (min-width:560px) {
  [data-slot="qr-code-scan-login"] [data-layout] { flex-direction:row; align-items:center; gap:32px; min-height:294px; }
  [data-slot="qr-code-scan-login"] [data-code-column], [data-slot="qr-code-scan-login"][data-password-open="true"] [data-code-column] { display:flex; width:228px; flex-shrink:0; }
  [data-slot="qr-code-scan-login"] [data-heading-break], [data-slot="qr-code-scan-login"] [data-eyebrow] { display:block; }
}
@media (prefers-reduced-motion:reduce) {
  [data-slot="qr-code-scan-login"] *, [data-slot="qr-code-scan-login"] *::before, [data-slot="qr-code-scan-login"] *::after { animation:none !important; transition:none !important; }
}
`;

export function QrCodeScanLogin({
  qrSrc, qrModules, status, defaultStatus = 'waiting', onStatusChange, onRefresh,
  expiresInSeconds = 60, codeId, deviceName = 'your phone', onUsePassword, onPasswordSubmit,
  passwordOpen, defaultPasswordOpen = false, onPasswordOpenChange, passwordPending = false,
  passwordError, appName = 'your workspace', logo, steps = DEFAULT_STEPS,
  welcomeMessage = 'Welcome back', className = '', autoplay = false, codeHint, statusText: statusOverride,
}) {
  const id = useId();
  const [localStatus, setLocalStatus] = useState(defaultStatus);
  const [localOpen, setLocalOpen] = useState(defaultPasswordOpen);
  const [showPassword, setShowPassword] = useState(false);
  const [generation, setGeneration] = useState(0);
  const lifetime = Number.isFinite(expiresInSeconds) ? Math.max(0, Math.ceil(expiresInSeconds)) : 60;
  const [remaining, setRemaining] = useState(lifetime);
  const deadline = useRef(0);
  const timerIdentity = useRef([]);
  const notified = useRef(false);
  const statusCallback = useRef(onStatusChange);
  const emailRef = useRef(null);
  const toggleRef = useRef(null);
  const focusIntent = useRef(false);
  const currentStatus = status ?? localStatus;
  const open = passwordOpen ?? localOpen;
  const matrixValid = Boolean(qrModules?.length && qrModules.every((row) => row.length === qrModules.length));
  const hasCode = Boolean(qrSrc || matrixValid);
  const expired = currentStatus === 'expired';
  const confirmed = currentStatus === 'confirmed';
  const scanned = currentStatus === 'scanned';
  // Expired codes remain unusable even while a controlled host handles the expiry callback.
  const timedOut = hasCode && remaining === 0 && !confirmed;
  const unavailable = expired || timedOut;
  const stage = confirmed || scanned ? 3 : 1;
  const statusText = statusOverride ?? (unavailable ? 'Code expired · get a fresh one' : confirmed ? 'Signed in' : scanned ? `Scanned on ${deviceName} · confirm on your phone` : 'Waiting for scan…');

  useEffect(() => { statusCallback.current = onStatusChange; }, [onStatusChange]);
  useEffect(() => {
    const identity = [lifetime, codeId, qrSrc, qrModules, generation];
    // StrictMode replays effects, but a zero-second session must expire only once.
    if (identity.every((value, index) => Object.is(timerIdentity.current[index], value))) return;
    timerIdentity.current = identity;
    deadline.current = Date.now() + lifetime * 1000;
    notified.current = false;
    setRemaining(lifetime);
  }, [lifetime, codeId, qrSrc, qrModules, generation]);

  useEffect(() => {
    if (currentStatus === 'confirmed' || currentStatus === 'expired' || !hasCode) return undefined;
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000));
      setRemaining(seconds);
      if (seconds === 0 && !notified.current) {
        notified.current = true;
        if (status === undefined) setLocalStatus('expired');
        statusCallback.current?.('expired');
      }
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [currentStatus, status, hasCode, lifetime, codeId, qrSrc, qrModules, generation]);

  useEffect(() => {
    if (!open) setShowPassword(false);
    if (!focusIntent.current) return;
    focusIntent.current = false;
    if (open) emailRef.current?.focus(); else toggleRef.current?.focus();
  }, [open]);

  const requestOpen = (next) => {
    focusIntent.current = true;
    if (passwordOpen === undefined) setLocalOpen(next);
    onPasswordOpenChange?.(next);
    if (next) onUsePassword?.();
  };
  const refresh = () => {
    setGeneration((value) => value + 1);
    if (status === undefined) setLocalStatus('waiting');
    onStatusChange?.('waiting');
    onRefresh?.();
  };
  const submit = (event) => {
    event.preventDefault();
    if (passwordPending || !onPasswordSubmit) return;
    const fields = new FormData(event.currentTarget);
    onPasswordSubmit(String(fields.get('email') ?? '').trim(), String(fields.get('password') ?? ''));
  };

  return (
    <section aria-labelledby={`${id}-title`} data-slot="qr-code-scan-login" data-status={currentStatus} data-unavailable={unavailable} data-autoplay={autoplay ? 'on' : 'off'} data-password-open={open}
      className={`w-full max-w-[660px] rounded-[28px] border border-line bg-surface text-ink shadow-pop ${className}`}>
      <style>{MOTION}</style>
      <header className="flex items-center justify-between gap-3 px-6 pt-6 pb-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-solid text-on-primary" aria-hidden="true">{logo ?? <ScanLine className="size-5" />}</span>
          <div className="min-w-0"><h2 id={`${id}-title`} className="text-sm font-semibold tracking-tight break-words">{appName}</h2><p className="text-[11px] text-muted">Desktop sign-in</p></div>
        </div>
        <span aria-hidden="true" className="flex shrink-0 items-center gap-2 rounded-full border border-line px-3 py-2 text-muted"><Smartphone className="size-3.5" /><span className="h-px w-4 bg-line" /><Monitor className="size-3.5" /></span>
      </header>

      <div data-layout className="px-6 pb-5">
        <div data-code-column className="flex flex-col items-center">
          <div className="relative rounded-[24px] border border-line bg-sunken p-2.5">
            <div data-qr-tile className="relative flex size-[200px] items-center justify-center overflow-hidden rounded-2xl bg-white text-[#0B1020]">
              <div data-qr-art aria-hidden={unavailable || confirmed || undefined} className={`size-full transition-[filter,opacity] duration-300 ${unavailable ? 'opacity-25 blur-sm' : confirmed ? 'opacity-10 blur-sm' : 'opacity-100'}`}>
                {qrSrc ? <img src={qrSrc} alt={`Scan to sign in to ${appName}`} className="size-full object-contain p-3" /> : matrixValid ? (
                  <svg data-qr-svg role="img" aria-label={`Scan to sign in to ${appName}`} viewBox={`0 0 ${qrModules.length + 8} ${qrModules.length + 8}`} shapeRendering="crispEdges" className="size-full" fill="currentColor">
                    {qrModules.flatMap((row, y) => row.map((filled, x) => (filled ? <rect key={`${x}-${y}`} x={x + 4} y={y + 4} width="1" height="1" /> : null)))}
                  </svg>
                ) : <span className="flex size-full flex-col items-center justify-center gap-3 text-center text-xs"><ScanLine className="size-10" aria-hidden="true" />Your sign-in code <br />will appear here</span>}
              </div>
              {hasCode && currentStatus === 'waiting' && !unavailable && !open && autoplay && <span data-scan-line aria-hidden="true" className="pointer-events-none absolute inset-x-2 top-0 h-0.5 bg-primary shadow-[0_0_12px_var(--primary)]" />}
              {scanned && !unavailable && <span data-phone className="absolute flex size-14 items-center justify-center rounded-2xl border border-line bg-surface text-ink shadow-pop"><Smartphone className="size-7" aria-hidden="true" /></span>}
              {confirmed && <div data-stamp className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-3 text-center"><span className="flex size-16 items-center justify-center rounded-full bg-solid text-on-primary ring-8 ring-primary-tint"><Check className="size-8" strokeWidth={2.5} aria-hidden="true" /></span><p className="text-[13px] font-semibold">{welcomeMessage}</p></div>}
              {unavailable && <button type="button" data-refresh onClick={refresh} className={`absolute flex items-center gap-2 rounded-full bg-surface px-4 py-2.5 text-xs font-medium text-ink shadow-pop ${FOCUS}`}><RefreshCw className="size-3.5" aria-hidden="true" />Refresh code</button>}
            </div>
            <span className="absolute -bottom-2.5 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-surface px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-muted" data-countdown aria-hidden="true">
              <ShieldCheck className="size-3" />{confirmed ? 'Device connected' : unavailable ? 'Session expired' : hasCode ? `Expires in ${remaining}s` : 'Waiting for a code'}
            </span>
          </div>
          {codeHint && !unavailable && !confirmed && <div data-code-hint className="mt-5">{codeHint}</div>}
          <p role="status" aria-live="polite" aria-atomic="true" data-login-status className="mt-5 min-h-8 max-w-[250px] text-center text-[11px] leading-4 text-muted">{hasCode ? statusText : 'Waiting for a sign-in code…'}</p>
        </div>

        <div data-guidance>
          {open ? <form id={`${id}-password`} data-password-form onSubmit={submit} aria-label="Password sign-in" aria-busy={passwordPending} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); requestOpen(false); } }}>
            <h3 className="text-xl font-semibold tracking-tight">A familiar way in.</h3>
            <p className="mt-1 mb-4 text-xs text-muted">Sign in with your email and password.</p>
            <label htmlFor={`${id}-email`} className="mb-1 block text-[11px] font-medium">Email address</label>
            <input ref={emailRef} id={`${id}-email`} name="email" type="email" autoComplete="username" autoCapitalize="none" spellCheck={false} required disabled={passwordPending} placeholder="you@example.com" className={`h-10 w-full rounded-xl border border-line bg-soft px-3 text-xs disabled:opacity-60 ${FOCUS}`} />
            <label htmlFor={`${id}-password-input`} className="mt-3 mb-1 block text-[11px] font-medium">Password</label>
            <div className="relative"><input id={`${id}-password-input`} name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" required disabled={passwordPending} aria-invalid={passwordError ? true : undefined} aria-describedby={passwordError ? `${id}-error` : undefined} placeholder="Enter your password" className={`h-10 w-full rounded-xl border border-line bg-soft pr-11 pl-3 text-xs disabled:opacity-60 ${FOCUS}`} /><button type="button" aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword} onClick={() => setShowPassword(!showPassword)} className={`absolute inset-y-1 right-1 flex w-8 items-center justify-center rounded-lg text-muted ${FOCUS}`}>{showPassword ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}</button></div>
            {passwordError && <p id={`${id}-error`} role="alert" className="mt-2 text-xs font-semibold text-danger-ink">{passwordError}</p>}
            <button type="submit" disabled={passwordPending} className={`mt-4 flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-solid text-xs font-medium text-on-primary hover:opacity-90 disabled:opacity-60 ${FOCUS}`}>{passwordPending ? 'Signing in…' : 'Sign in'}<ArrowRight className="size-3.5" aria-hidden="true" /></button>
          </form> : <div id={`${id}-password`}>
            <p data-eyebrow className="mb-2 text-[10px] font-medium tracking-[.18em] text-muted uppercase">Phone → desktop</p>
            <h3 className="text-[25px] leading-[1.15] font-semibold tracking-tight">Point. Confirm. <br data-heading-break />You’re in.</h3>
            <ol className="mt-4 space-y-3" aria-label="How to sign in">
              {steps.map((step, index) => <li key={`${index}-${step}`} data-step={index + 1} aria-current={!unavailable && stage === index + 1 ? 'step' : undefined} className="flex items-center gap-3 text-xs leading-4"><span className={`flex size-6 shrink-0 items-center justify-center rounded-full border text-[10px] font-medium ${!unavailable && stage >= index + 1 ? 'border-primary bg-solid text-on-primary' : 'border-line text-muted'}`} aria-hidden="true">{!unavailable && (confirmed || stage > index + 1) ? <Check className="size-3" /> : String(index + 1).padStart(2, '0')}</span><span className={!unavailable && stage >= index + 1 ? 'text-ink' : 'text-muted'}>{step}</span></li>)}
            </ol>
          </div>}
        </div>
      </div>
      <footer className="flex items-center justify-between gap-3 rounded-b-[28px] border-t border-line bg-soft px-6 py-3.5">
        <span className="flex items-center gap-1.5 text-[10px] text-muted"><ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />{open ? 'Your usual sign-in' : 'Approve on your phone'}</span>
        <button ref={toggleRef} type="button" data-password-toggle aria-expanded={open} aria-controls={`${id}-password`} onClick={() => requestOpen(!open)} className={`flex items-center gap-1.5 rounded-md px-1 py-1 text-[11px] font-medium hover:text-muted ${FOCUS}`}>{open ? <ArrowLeft className="size-3.5" aria-hidden="true" /> : <KeyRound className="size-3.5" aria-hidden="true" />}{open ? 'Back to QR code' : 'Use password instead'}</button>
      </footer>
    </section>
  );
}

export default QrCodeScanLogin;
