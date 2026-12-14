import { Link } from 'react-router-dom';
import { cx } from '../../components/ui/index.jsx';
import { useAuthStore } from '../../stores/authStore.js';

// Shared by the public landing and About pages (design reference: SyncSpace.html).

// Cards on the public pages: frosted glass over the moving background (as on the log-in page).
export const glass = 'rounded-[32px] border border-white/80 bg-white/70 shadow-[0_12px_32px_rgba(75,50,195,.08)] backdrop-blur-md';

// The people behind each layer.
export const TEAM = [
  { tag: 'API', name: 'Tirth Vaghela', initials: 'TV', color: 'var(--user-1)', role: 'Backend APIs and authentication', stack: 'EXPRESS · JWT · REFRESH COOKIE', layer: 'API', tile: 'bg-[#FFE8DD] text-[#9A3412]' },
  { tag: 'DATABASE', name: 'Mimansa Patle', initials: 'MP', color: 'var(--user-4)', role: 'Database design, search and testing', stack: 'MONGODB · REDIS · CYPRESS', layer: 'Database', tile: 'bg-[#DDF7F2] text-[#115E59]' },
  { tag: 'UI', name: 'Priyanka Awachar', initials: 'PA', color: 'var(--user-2)', role: 'Frontend: boards and drag-and-drop UI', stack: 'REACT · DND-KIT · TIPTAP', layer: 'UI', tile: 'bg-[#FDE7F2] text-[#9D174D]' },
  { tag: 'SOCKETS', name: 'Aadarsh Tripathi', initials: 'AT', color: 'var(--user-3)', role: 'Real-time features and live notes', stack: 'SOCKET.IO · YJS', layer: 'Sockets', tile: 'bg-[#E3EDFF] text-[#1E3A8A]' },
  { tag: 'DEPLOYMENT', name: 'Manish Sunil Chaudhari', initials: 'MC', color: 'var(--user-5)', role: 'DevOps: Docker, CI/CD, monitoring', stack: 'DOCKER · CI/CD · MONITORING', layer: 'Deploy', tile: 'bg-[#0B1020] text-accent' },
];

const PILL_SIZES = { md: 'h-[46px] px-[22px] text-[15px]', lg: 'h-[60px] px-[30px] text-[17px]' };
const PILL_VARIANTS = { primary: 'bg-solid text-on-primary', ink: 'bg-inverse text-on-inverse', surface: 'bg-surface text-ink' };

export function PillLink({ to, variant = 'primary', size = 'md', className, children }) {
  return (
    <Link to={to} className={cx('inline-flex shrink-0 items-center justify-center rounded-full font-semibold whitespace-nowrap shadow-card transition-[transform,opacity,box-shadow] duration-200 hover:-translate-y-px hover:opacity-95 hover:shadow-float', PILL_SIZES[size], PILL_VARIANTS[variant], className)}>
      {children}
    </Link>
  );
}

export const Logo = ({ className }) => (
  <Link to="/" aria-label="SyncSpace home" className={cx('flex items-center gap-2.5 text-ink', className)}>
    <span aria-hidden="true" className="display flex size-[34px] items-center justify-center rounded-[11px] bg-[#0B1020] text-[15px] text-accent">S</span>
    <span className="display text-[26px] leading-none">SyncSpace</span>
  </Link>
);

// Signed in: one way back into the app. Otherwise log in or sign up.
export function AccountLinks({ size = 'md' }) {
  const signedIn = useAuthStore((s) => s.status === 'in');
  if (signedIn) return <PillLink to="/home" size={size}>Open SyncSpace</PillLink>;
  return (
    <>
      <Link to="/login" className="text-[15px] font-semibold whitespace-nowrap text-ink hover:text-link">Log in</Link>
      <PillLink to="/signup" size={size} className="max-sm:hidden">Create a workspace</PillLink>
    </>
  );
}

export function SiteHeader({ className, children }) {
  return (
    <header className={cx('flex h-[68px] items-center gap-7 rounded-full border border-white bg-surface pr-3 pl-6 shadow-float', className)}>
      <Logo />
      {children}
      <span className="flex-1" />
      <AccountLinks />
    </header>
  );
}

export const Avatar = ({ person, size, className = 'display text-[20px]' }) => (
  <span aria-hidden="true" style={{ background: person.color, width: size, height: size }}
    className={cx('flex shrink-0 items-center justify-center rounded-full text-on-user', className)}>
    {person.initials}
  </span>
);
