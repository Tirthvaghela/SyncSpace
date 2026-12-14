import { zodResolver } from '@hookform/resolvers/zod';
import { AlertTriangle, Check, Eye, EyeOff, X } from 'lucide-react';
import { forwardRef, useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router-dom';
import { BackdropLines } from '../../components/Backdrop.jsx';
import { cx, Field, inputClass } from '../../components/ui/index.jsx';
import { PASSWORD_RULES, strength } from './schemas.js';
import './auth.css';

// Log in, sign up and forgot password share one light, full-screen layout (AuthLayout below).

// What the workspace is for: the serif word under the headline cycles through these.
const WORDS = ['boards', 'live notes', 'comments', 'your whole team'];
const WORD_MS = 2400;

// The three ideas behind SyncSpace, set as a ruled list (each line describes what the app does).
const PILLARS = [
  ['01', 'Plan', 'Kanban boards in four views. Drag cards with a mouse, touch or the keyboard.'],
  ['02', 'Write', 'Live notes with named cursors, embedded cards and version history.'],
  ['03', 'Together', 'Comments, @mentions, and every change on screen for everyone at once.'],
];

// Small facts under the pillars: what the workspace has, one word or two each.
// Shown on sign-up too, so nothing here about QR sign-in (that page has none).
const FACTS = ['4 board views', '4 roles', 'Live notes', '@mentions', 'Due-date reminders', 'Version history'];

// "One workspace for <word>": the word slides in, then gives way to the next. Still (the first
// word) for people who ask for reduced motion.
function RotatingWord() {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return undefined;
    const timer = window.setInterval(() => setIndex((i) => (i + 1) % WORDS.length), WORD_MS);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <span className="relative inline-flex h-[1.2em] overflow-hidden align-bottom">
      <span key={index} className="auth-word font-accent text-link">{WORDS[index]}</span>
    </span>
  );
}

// The story beside the form on wide screens. Decoration only (hidden from screen readers).
function Story() {
  return (
    <div aria-hidden="true" className="hidden flex-col gap-9 lg:flex">
      <span className="flex items-center gap-2 self-start rounded-full border border-white/80 bg-white/60 px-3.5 py-1.5 font-mono text-[11px] tracking-[.08em] text-text2 backdrop-blur-md">
        <span className="size-1.5 animate-live rounded-full bg-accent" />REAL-TIME COLLABORATION
      </span>
      <div className="flex flex-col gap-6">
        <p className="display text-[clamp(60px,6.6vw,132px)] leading-[.84]">Plan it. Write it.<br /><span className="font-accent text-link">Together, live.</span></p>
        <p className="text-[clamp(24px,2.2vw,38px)] leading-tight font-semibold tracking-[-.02em] text-ink2">
          One workspace for <RotatingWord />
        </p>
      </div>
      <ol className="flex max-w-[720px] flex-col">
        {PILLARS.map(([number, title, text], i) => (
          <li key={title} className="auth-rise grid grid-cols-[48px_minmax(150px,200px)_minmax(0,1fr)] items-center gap-3 border-t border-[#0B1020]/10 py-[18px] last:border-b 2xl:py-6"
            style={{ animationDelay: `${250 + i * 140}ms` }}>
            <span className="font-mono text-[12px] font-semibold text-primary-ink">{number}</span>
            <span className="display text-[clamp(34px,2.6vw,48px)] leading-none">{title}</span>
            <span className="text-[15px] leading-snug text-text2 2xl:text-[16.5px]">{text}</span>
          </li>
        ))}
      </ol>
      <ul className="auth-rise flex max-w-[720px] flex-wrap gap-2" style={{ animationDelay: '700ms' }}>
        {FACTS.map((fact) => (
          <li key={fact} className="rounded-full border border-white/80 bg-white/55 px-3.5 py-1.5 font-mono text-[11.5px] tracking-[.06em] text-text2 uppercase backdrop-blur-md">{fact}</li>
        ))}
      </ul>
    </div>
  );
}

// Log in, sign up and forgot password: one full-screen light background, the story on the left
// and the form in a glass card on the right (centred alone on small screens).
export function AuthLayout({ children }) {
  return (
    <div className="theme-light auth-mesh relative flex min-h-dvh flex-col overflow-hidden text-ink">
      <BackdropLines />
      <header className="relative z-10 flex items-center justify-between gap-4 px-5 pt-5 md:px-10 md:pt-7">
        <Link to="/" aria-label="SyncSpace home" className="flex items-center gap-2.5 text-ink">
          <span aria-hidden="true" className="display flex size-[34px] items-center justify-center rounded-[11px] bg-[#0B1020] text-[15px] text-accent">S</span>
          <span className="display text-[26px] leading-none">SyncSpace</span>
        </Link>
        <Link to="/" className="rounded-full border border-white/80 bg-white/60 px-4 py-2 text-sm font-semibold text-text2 backdrop-blur-md hover:bg-white hover:text-ink">Back to site</Link>
      </header>
      <div className="relative z-10 mx-auto grid w-full max-w-[1640px] flex-1 items-center gap-12 px-5 py-10 md:px-10 lg:grid-cols-[minmax(0,1fr)_440px] xl:gap-20 xl:px-16 2xl:grid-cols-[minmax(0,1fr)_500px] 2xl:gap-28">
        <Story />
        <main className="mx-auto w-full max-w-[440px] 2xl:max-w-[500px]">{children}</main>
      </div>
    </div>
  );
}

// The highlighted word of a card title, in the serif of the font pairing (styles/globals.css).
export const Accent = ({ children }) => <span className="font-accent text-link">{children}</span>;

export const AuthCard = ({ title, subtitle, icon: Icon, className, children }) => (
  <div className={cx('auth-rise flex w-full flex-col gap-5 rounded-[28px] border border-white/90 bg-white/75 p-7 shadow-[0_24px_60px_rgba(75,50,195,.14)] backdrop-blur-xl md:p-9', className)}>
    {Icon && <span className="flex size-14 items-center justify-center rounded-[20px] bg-primary-tint text-primary"><Icon size={24} aria-hidden="true" /></span>}
    <div className="flex flex-col gap-2">
      <h1 className="display text-[clamp(40px,4.2vw,56px)] leading-[.9]">{title}</h1>
      {subtitle && <p className="text-[15px] leading-relaxed text-muted">{subtitle}</p>}
    </div>
    {children}
  </div>
);

export const FormAlert = ({ children }) => children ? (
  <div role="alert" className="flex gap-2 rounded-[18px] bg-danger-tint px-3.5 py-3 text-[13px] text-danger-ink"><AlertTriangle size={15} className="mt-0.5 shrink-0" aria-hidden="true" /><span>{children}</span></div>
) : null;

// The account pages' softer field: a light border, a translucent fill and a glow on focus.
export const glassInputClass = 'h-12 w-full min-w-0 rounded-2xl border border-line bg-soft px-4 text-ink outline-none transition-[border-color,box-shadow,background-color] focus:border-primary focus:bg-surface focus:shadow-[0_0_0_4px_var(--primary-tint)] aria-invalid:border-danger aria-invalid:bg-overdue';

// Every password field (account pages and Settings): hidden by default, with a show/hide button.
const PasswordInput = forwardRef(function PasswordInput({ className, ...props }, ref) {
  const [shown, setShown] = useState(false);
  return (
    <div className="relative">
      <input {...props} ref={ref} type={shown ? 'text' : 'password'} className={cx(className, 'pr-12')} />
      <button type="button" onClick={() => setShown((s) => !s)} aria-label="Show password" aria-pressed={shown} aria-controls={props.id}
        title={shown ? 'Hide password' : 'Show password'}
        className="absolute inset-y-0 right-1 my-auto flex size-10 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-ink">
        {shown ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </div>
  );
});

// `fieldClass`: the input style; the account pages pass glassInputClass.
export function useZodForm(schema, defaultValues, { fieldClass = inputClass } = {}) {
  const form = useForm({ resolver: zodResolver(schema), mode: 'onTouched', defaultValues });
  const { register, formState: { errors } } = form;
  const input = (name, label, props, extra) => (
    <Field label={label} error={errors[name]?.message} {...extra}>
      {(aria) => props?.type === 'password'
        ? <PasswordInput {...aria} {...props} {...register(name)} className={fieldClass} />
        : <input {...aria} {...props} {...register(name)} className={fieldClass} />}
    </Field>
  );
  return { ...form, input };
}

export function PasswordMeter({ value }) {
  const score = strength(value);
  return (
    <div className="flex flex-col gap-1.5">
      <div role="img" aria-label={`Password strength ${score} of 4`} className="flex gap-1">{[1, 2, 3, 4].map((n) => <span key={n} className={cx('h-1.5 flex-1 rounded-full', n <= score ? 'bg-primary' : 'bg-line')} />)}</div>
      {PASSWORD_RULES.map(([label, test]) => {
        const ok = test(value);
        const Icon = ok ? Check : X;
        return <span key={label} className={cx('flex items-center gap-1.5 text-[12.5px]', ok ? 'font-semibold text-primary-ink' : 'text-muted')}><Icon size={13} aria-hidden="true" />{label}<span className="sr-only">{ok ? '(met)' : '(not met)'}</span></span>;
      })}
    </div>
  );
}

export function useCountdown(initial = 0) {
  const [seconds, setSeconds] = useState(initial);
  useEffect(() => {
    if (seconds <= 0) return undefined;
    const timer = setTimeout(() => setSeconds(seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);
  return [seconds, setSeconds];
}
export const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
