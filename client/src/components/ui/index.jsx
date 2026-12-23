import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ArrowDown, ArrowUp, Equal, WifiOff, X } from 'lucide-react';
import { useUiStore } from '../../stores/uiStore.js';

const cx = (...parts) => parts.filter(Boolean).join(' ');
export { cx };

const VARIANTS = {
  primary: 'bg-solid text-on-primary hover:opacity-90',
  ink: 'bg-inverse text-on-inverse hover:opacity-90',
  surface: 'bg-surface text-ink hover:bg-sunken',
  soft: 'bg-sunken text-ink hover:bg-line',
  tint: 'bg-primary-tint text-primary-ink hover:opacity-90',
  ghost: 'bg-transparent text-text2 hover:bg-sunken',
  danger: 'bg-danger-tint text-danger-ink hover:opacity-90',
  accent: 'bg-accent text-on-accent hover:opacity-90',
};
const SIZES = { sm: 'h-11 px-4 text-[13px] md:h-9', md: 'h-11 px-[18px] text-sm', lg: 'h-14 px-7 text-base' };

export function Button({ variant = 'primary', size = 'md', className, busy, children, disabled, ...props }) {
  return (
    <button type="button" disabled={disabled || busy} aria-busy={busy || undefined} {...props}
      className={cx('inline-flex shrink-0 items-center justify-center gap-2 rounded-full font-semibold whitespace-nowrap transition-[background,opacity] disabled:opacity-50', VARIANTS[variant], SIZES[size], className)}>
      {busy && <Spinner />}
      {children}
    </button>
  );
}

export function IconButton({ label, className, children, ...props }) {
  return (
    <button type="button" aria-label={label} title={label} {...props}
      className={cx('relative inline-flex size-11 shrink-0 items-center justify-center rounded-full text-ink hover:bg-sunken disabled:opacity-50', className)}>
      {children}
    </button>
  );
}

export const Spinner = () => <span aria-hidden="true" className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;

export function Avatar({ user, size = 34, ring, className }) {
  if (!user) return null;
  return (
    <span title={user.name} role="img" aria-label={user.name}
      className={cx('inline-flex shrink-0 items-center justify-center rounded-full font-bold text-on-user', className)}
      style={{ width: size, height: size, background: user.color, fontSize: Math.max(9, size * 0.34), boxShadow: ring ? `0 0 0 2.5px ${ring}` : undefined }}>
      {user.initials}
    </span>
  );
}

export function AvatarStack({ users, size = 22, ring = 'var(--surface)' }) {
  return <span className="flex pl-1.5">{users.map((u) => <Avatar key={u.id} user={u} size={size} ring={ring} className="-ml-1.5" />)}</span>;
}

export const PRIORITIES = {
  low: { label: 'Low', icon: ArrowDown, bg: 'var(--pri-low-bg)', fg: 'var(--pri-low-fg)' },
  medium: { label: 'Medium', icon: Equal, bg: 'var(--pri-med-bg)', fg: 'var(--pri-med-fg)' },
  high: { label: 'High', icon: ArrowUp, bg: 'var(--pri-high-bg)', fg: 'var(--pri-high-fg)' },
  urgent: { label: 'Urgent', icon: AlertTriangle, bg: 'var(--pri-urgent-bg)', fg: 'var(--pri-urgent-fg)' },
};
export const PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low'];

export function PriorityPill({ value, large }) {
  const { label, icon: Icon, bg, fg } = PRIORITIES[value];
  return (
    <span className={cx('inline-flex items-center gap-1 rounded-full pr-2 pl-1.5 font-sans font-bold', large ? 'h-7 px-3 text-[13px]' : 'h-[22px] text-[11px]')} style={{ background: bg, color: fg }}>
      <Icon size={large ? 14 : 12} strokeWidth={2.6} aria-hidden="true" />{label}
    </span>
  );
}

export const PreviewBadge = () => <span className="rounded-full bg-accent-tint px-1.5 py-0.5 font-mono text-[10px] font-semibold text-warn">PREVIEW</span>;
export const Kbd = ({ children }) => <kbd className="inline-flex h-7 min-w-7 items-center justify-center rounded-lg bg-sunken px-2 font-mono text-xs text-text2">{children}</kbd>;
export const Panel = ({ dark, className, ...props }) => <section className={cx('rounded-pane p-5', dark ? 'bg-panel text-on-panel' : 'bg-surface', className)} {...props} />;
export const SectionTitle = ({ as: Tag = 'h2', className, ...props }) => <Tag className={cx('display text-[26px]', className)} {...props} />;

export function Field({ label, error, hint, action, className, children }) {
  const id = useId();
  return (
    <div className={cx('flex flex-col gap-1.5', className)}>
      <div className="flex justify-between text-[13px]"><label htmlFor={id} className="font-bold">{label}</label>{action}</div>
      {children({ id, 'aria-invalid': Boolean(error), 'aria-describedby': error || hint ? `${id}-note` : undefined })}
      {(error || hint) && <p id={`${id}-note`} className={cx('text-[12.5px] font-semibold', error ? 'text-danger-ink' : 'text-muted')}>{error || hint}</p>}
    </div>
  );
}
export const inputClass = 'h-12 w-full min-w-0 rounded-input border-2 border-transparent bg-sunken px-3.5 text-ink outline-none focus:border-primary focus:bg-surface aria-invalid:border-danger aria-invalid:bg-overdue';

export function Tabs({ tabs, value, onChange, label }) {
  const onKeyDown = (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    const next = tabs[(tabs.findIndex((t) => t.id === value) + step + tabs.length) % tabs.length];
    onChange(next.id);
    e.currentTarget.querySelector(`[data-tab="${next.id}"]`)?.focus();
  };
  return (
    <div role="tablist" aria-label={label} onKeyDown={onKeyDown} className="flex max-w-full gap-0.5 overflow-x-auto rounded-full bg-surface p-1 [scrollbar-width:none]">
      {tabs.map(({ id, label: text, icon: Icon, preview }) => (
        <button key={id} type="button" role="tab" data-tab={id} aria-selected={value === id} tabIndex={value === id ? 0 : -1} onClick={() => onChange(id)}
          className={cx('flex h-11 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold md:h-9', value === id ? 'bg-inverse text-on-inverse' : 'text-text2 hover:bg-sunken')}>
          {Icon && <Icon size={15} aria-hidden="true" />}{text}{preview && <PreviewBadge />}
        </button>
      ))}
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)}
      className="inline-flex size-11 items-center justify-center rounded-full disabled:opacity-50">
      <span className={cx('flex h-6 w-10 rounded-full p-[3px] transition-colors', checked ? 'justify-end bg-solid' : 'bg-strong')}><span className="size-[18px] rounded-full bg-surface" /></span>
    </button>
  );
}

export function CheckBox({ checked, size = 20 }) {
  return (
    <span aria-hidden="true" className={cx('inline-flex shrink-0 items-center justify-center rounded-[7px] border-[1.5px]', checked ? 'border-primary bg-solid text-on-primary' : 'border-strong bg-surface')} style={{ width: size, height: size }}>
      {checked && <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="3.5"><path d="M4 12l6 6L20 6" /></svg>}
    </span>
  );
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[contenteditable="true"],[tabindex]:not([tabindex="-1"])';

export function useFocusTrap(ref, onClose) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    const node = ref.current;
    if (!node.contains(document.activeElement)) (node.querySelector('[data-autofocus]') ?? node.querySelector(FOCUSABLE) ?? node).focus();
    const onKeyDown = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close.current(); }
      if (e.key !== 'Tab' || e.defaultPrevented) return; // e.g. the editor indenting a list
      const items = [...node.querySelectorAll(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      const edge = e.shiftKey ? items[0] : items.at(-1);
      // Also when focus is on the panel itself (a click on its background): Shift+Tab would leave it.
      const current = document.activeElement;
      if (!items.length) e.preventDefault();
      else if (current === edge || current === node || !node.contains(current)) { e.preventDefault(); (e.shiftKey ? items.at(-1) : items[0]).focus(); }
    };
    node.addEventListener('keydown', onKeyDown);
    return () => {
      node.removeEventListener('keydown', onKeyDown);
      // Leave focus alone if something else already took it, such as a field the menu opened.
      const now = document.activeElement;
      if (!now || now === document.body || node.contains(now)) previous?.focus?.();
    };
  }, [ref]);
}

export function Dialog({ title, onClose, children, wide }) {
  const ref = useRef(null);
  const id = useId();
  useFocusTrap(ref, onClose);
  return createPortal(
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-scrim p-4 sm:items-center" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}
        className={cx('max-h-full w-full animate-in overflow-y-auto rounded-modal bg-surface p-7 shadow-pop', wide ? 'max-w-3xl' : 'max-w-md')}>
        <div className="mb-4 flex items-start gap-3"><h2 id={id} className="display flex-1 text-[40px]">{title}</h2><IconButton label="Close" onClick={onClose} className="bg-sunken"><X size={18} /></IconButton></div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

// Button plus floating panel. Rendered in a portal so scroll containers cannot clip it.
export function Popover({ trigger, children, width = 220, align = 'start', label }) {
  const [box, setBox] = useState(null);
  const anchor = useRef(null);
  const open = () => {
    const rect = anchor.current.getBoundingClientRect();
    const w = Math.min(width, window.innerWidth - 16);
    const left = Math.min(Math.max(8, align === 'end' ? rect.right - w : rect.left), window.innerWidth - w - 8);
    const below = window.innerHeight - rect.bottom - 16;
    setBox(below > 260 || below > rect.top
      ? { left, width: w, top: rect.bottom + 8, maxHeight: below }
      : { left, width: w, bottom: window.innerHeight - rect.top + 8, maxHeight: rect.top - 16 });
  };
  const close = () => setBox(null);
  return (
    <>
      <span ref={anchor} className="inline-flex">{trigger({ onClick: () => (box ? close() : open()), 'aria-expanded': Boolean(box), 'aria-haspopup': 'dialog' })}</span>
      {box && <PopoverPanel box={box} anchor={anchor} close={close} label={label}>{children}</PopoverPanel>}
    </>
  );
}
function PopoverPanel({ box, anchor, close, label, children }) {
  const ref = useRef(null);
  useFocusTrap(ref, close);
  useEffect(() => {
    const outside = (e) => { if (!ref.current.contains(e.target) && !anchor.current?.contains(e.target)) close(); };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', close); };
  });
  return createPortal(
    <div ref={ref} role="dialog" aria-label={label} tabIndex={-1} style={box} className="fixed z-50 flex animate-in flex-col gap-0.5 overflow-y-auto rounded-[20px] bg-surface p-2 text-ink shadow-pop">
      {typeof children === 'function' ? children(close) : children}
    </div>,
    document.body,
  );
}
export function MenuItem({ icon: Icon, danger, className, children, ...props }) {
  return (
    <button type="button" {...props} className={cx('flex min-h-11 w-full items-center gap-2.5 rounded-xl px-2.5 text-left text-[13px] font-semibold disabled:opacity-50', danger ? 'text-danger-ink hover:bg-danger-tint' : 'text-ink hover:bg-sunken', className)}>
      {Icon && <Icon size={15} aria-hidden="true" />}{children}
    </button>
  );
}

export const Skeleton = ({ className }) => <div aria-hidden="true" className={cx('animate-shimmer rounded-card bg-line', className)} />;

export function StateCard({ title, text, children, role }) {
  return (
    <div role={role} className="mx-auto flex w-full max-w-[440px] flex-col items-center gap-3 rounded-pane bg-surface p-8 text-center shadow-float">
      <h2 className="display text-[40px]">{title}</h2>
      {text && <p className="leading-relaxed text-muted">{text}</p>}
      {children && <div className="mt-2 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  );
}

// Loading, error and offline-with-nothing-cached, shared by every screen. "Offline" means the
// server could not be reached, not that the real-time socket is down: the REST API can work
// without it, and then the server's own error is the one to show.
export function ScreenState({ status, error, onRetry, skeleton, children }) {
  const reachable = useUiStore((s) => s.serverReachable);
  if (status === 'loading') return <div aria-busy="true" aria-label="Loading">{skeleton ?? <div className="flex flex-col gap-3"><Skeleton className="h-16" /><Skeleton className="h-40" /><Skeleton className="h-24" /></div>}</div>;
  if (status === 'error') {
    return reachable
      ? <StateCard role="alert" title="Something went wrong" text={error}><Button onClick={onRetry}>Try again</Button></StateCard>
      : <StateCard role="alert" title="You're offline" text="This page hasn't been loaded yet. It will open when you reconnect."><Button onClick={onRetry}><WifiOff size={16} />Try again</Button></StateCard>;
  }
  return children;
}
