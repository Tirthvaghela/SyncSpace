import { Bell, ChartGantt, Check, MessageSquare, RotateCcw, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { cx, PriorityPill } from '../../components/ui/index.jsx';
import { useAuthStore } from '../../stores/authStore.js';
import { BackdropLines } from '../../components/Backdrop.jsx';
import '../auth/auth.css';
import { AccountLinks, glass, Logo, PillLink, SiteHeader } from './parts.jsx';
import './landing.css';

// The public front page at "/", for everyone, signed in or not (design reference: SyncSpace.html,
// "Landing"). Text describes what SyncSpace does today: the reference's integrations preview
// and lint stage are left out because neither exists. Styled like the About page: the log-in page's
// moving background fixed behind it, glass cards, and a label over each section heading.

const SECTIONS = [['how', 'How it works'], ['features', 'Features'], ['roles', 'Roles'], ['ship', 'How we ship']];
const h2 = 'display text-[clamp(52px,7.2vw,104px)] leading-[.84]';
const section = 'landing-section px-5 pt-24 md:px-16 md:pt-[140px]';
// Labels sit straight on the colour backdrop, where --muted falls under 4.5:1 over the strongest
// violet; --text-2 stays above it.
const Eyebrow = ({ children, className = 'text-text2' }) => <span className={cx('eyebrow', className)}>{children}</span>;

const PROBLEMS = [
  ['Context gets lost between apps', 'The card says done, the doc says blocked, and the reason is buried in chat.'],
  ['Updates arrive late', 'People work from a stale board until someone refreshes or asks.'],
  ['Small teams ship by hand', 'No pipeline, no staging, and a rollback means a late night.'],
];

const STEPS = [
  { title: 'Create a workspace', text: 'Sign up, name your team, and you become its Owner. Start from a sprint, bug triage or content template.', box: 'bg-primary-tint', num: 'text-primary', body: 'text-primary-ink' },
  { title: 'Invite with a role', text: 'Admins manage the workspace, Members edit, and Viewers see only the boards you share with them.', box: 'bg-accent-tint', num: 'text-[#C77A0A]', body: 'text-warn' },
  { title: 'Work in the same place', text: 'Move cards, write notes and comment. Everyone sees each change within a few hundred milliseconds.', box: 'bg-[#0B1020] text-[#E6E9F5]', num: 'text-accent', body: 'text-[#C9CEE2]', heading: 'text-white' },
];

const SMALL_FEATURES = [
  { icon: MessageSquare, title: 'Comments', text: 'Threads on every card. Type @ to pull someone in.' },
  { icon: Bell, title: 'Inbox', text: 'Mentions, assignments and due dates, with a setting for each kind.' },
  { icon: ChartGantt, title: 'Calendar + timeline', text: 'Drag to a new day, stretch a bar, see dependencies before they slip.' },
];

// Mirrors the permission table in client/src/lib/permissions.js (the server enforces the same).
const ROLES = [
  ['Invite people and manage roles', true, false, false],
  ['Workspace settings, members, monitoring', true, false, false],
  ['Create and edit boards, cards, notes', true, true, false],
  ['Comment, @mention, upload files', true, true, false],
  ['View boards and notes', 'All', 'All', 'Shared'],
];

// The stages in .github/workflows/ci.yml and deploy.yml.
const PIPELINE = [
  ['01 · EVERY PULL REQUEST', 'Test', 'Jest and Supertest across the API, with a coverage summary.'],
  ['02 · EVERY PULL REQUEST', 'Build', 'Production client build, checked for leftover mock code.'],
  ['03 · EVERY PULL REQUEST', 'E2E', 'Cypress runs through the app in a real browser.'],
  ['04 · EVERY PULL REQUEST', 'Docker', 'API and web images, started and health-checked.'],
  ['05 · DEPLOY', 'Release', 'Staging after green CI on main, production on request, each smoke-checked with rollback.'],
];

const DemoCard = ({ id, title, priority, className, style }) => (
  <div className={cx('flex flex-col gap-1.5 rounded-card bg-surface px-3.5 py-3 text-sm', className)} style={style}>
    <span className="font-mono text-[11px] text-muted">{id}</span>
    <span className="font-bold">{title}</span>
    {priority && <span className="self-start"><PriorityPill value={priority} /></span>}
  </div>
);

const Column = ({ title, children }) => (
  <div className="flex w-[300px] flex-none flex-col gap-2 rounded-pane bg-column px-3 py-4">
    <span className="display px-1.5 pb-1.5 text-[26px]">{title}</span>
    {children}
  </div>
);

// Illustration only: one card moving to Review while Aadarsh types in the sprint notes.
function HeroDemo() {
  return (
    <div role="img" aria-label="A card moving from In progress to Review while a teammate edits the sprint notes"
      className="landing-rise relative mx-5 mt-16 flex gap-5 overflow-hidden rounded-[40px] border border-white/80 bg-white/40 p-4 shadow-[0_24px_60px_rgba(75,50,195,.14)] backdrop-blur-md md:mx-8 md:h-[560px] md:p-7" style={{ animationDelay: '260ms' }}>
      <div aria-hidden="true" className="relative hidden flex-1 gap-4 md:flex">
        <Column title="In progress">
          <div className="h-[92px]" />
          <DemoCard id="TND-131" title="Refresh-token rotation with httpOnly cookie" priority="high" />
          <DemoCard id="TND-127" title="Text index for cards, notes and comments" priority="medium" />
        </Column>
        <Column title="Review">
          <div className="h-[92px] rounded-card border-2 border-dashed border-[var(--progress-2)]" />
          <DemoCard id="TND-150" title="Named cursors and selections in notes" />
        </Column>
        <div className="landing-card absolute top-[58px] left-3 z-[2] w-[276px]">
          <DemoCard id="TND-138" title="Keyboard drag with screen-reader announcements" priority="urgent" style={{ boxShadow: '0 0 0 3px var(--user-2), var(--sh-drag)' }} />
        </div>
        <div className="landing-cursor absolute top-[110px] left-[200px] z-[3] flex flex-col items-start">
          <span className="size-0 border-8 border-[var(--user-2)] border-r-transparent border-b-transparent" />
          <span className="mt-0.5 ml-3 rounded-full bg-[var(--user-2)] px-2.5 py-[3px] text-xs font-bold text-on-user">Mimansa</span>
        </div>
      </div>
      <div aria-hidden="true" className="flex w-full flex-none flex-col gap-3.5 rounded-pane bg-surface px-[30px] py-7 text-base leading-[1.6] text-ink2 md:max-xl:hidden xl:w-[460px]">
        <span className="eyebrow text-[11px]">NOTES · SPRINT 4 PLANNING</span>
        <span className="display text-[48px] leading-[.88] text-ink">Sprint 4 goals</span>
        <span>Ship reconnect handling, keyboard drag and named cursors before the Dec 5 demo.</span>
        <span className="flex items-center">
          Demo:&nbsp;<span className="landing-typing inline-block max-w-[260px] overflow-hidden whitespace-nowrap">two tabs, one card, one note</span>
          <span className="landing-blink relative inline-block h-6 w-[2.5px] rounded-sm bg-[var(--user-3)]">
            <span className="absolute -top-5 left-0 rounded-full bg-[var(--user-3)] px-2 text-[11px] leading-[18px] font-bold whitespace-nowrap text-on-user">Tirth</span>
          </span>
        </span>
        <span className="flex items-center gap-2.5"><span className="size-5 rounded-[7px] bg-primary" /><span className="text-[var(--faint)] line-through">Freeze scope on Monday</span></span>
        <span className="flex items-center gap-2.5"><span className="size-5 rounded-[7px] border-[1.5px] border-strong" /><span>Record a 2-minute walkthrough</span></span>
      </div>
    </div>
  );
}

const Mark = ({ value }) => {
  if (value === true) return <span className="flex size-8 items-center justify-center rounded-full bg-primary text-on-primary"><Check size={16} strokeWidth={3} aria-hidden="true" /><span className="sr-only">Yes</span></span>;
  if (value === false) return <span className="flex size-8 items-center justify-center rounded-full bg-canvas text-[var(--faint)]"><X size={15} strokeWidth={2.6} aria-hidden="true" /><span className="sr-only">No</span></span>;
  if (value === 'Shared') return <span className="inline-block h-7 rounded-full bg-accent-tint px-3 text-[12.5px] leading-7 font-bold whitespace-nowrap text-warn">Shared only</span>;
  return value;
};

export default function LandingPage() {
  const signedIn = useAuthStore((s) => s.status === 'in');
  return (
    <div className="theme-light relative isolate min-h-dvh bg-canvas text-base text-ink">
      <div aria-hidden="true" className="auth-mesh pointer-events-none fixed inset-0 -z-10"><BackdropLines /></div>
      <div className="sticky top-0 z-30 px-4 pt-4 md:px-8">
        <SiteHeader>
          <nav aria-label="Sections" className="hidden gap-6 text-[15px] font-semibold whitespace-nowrap text-text2 lg:flex">
            {SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`} className="text-text2 hover:text-ink">{label}</a>)}
          </nav>
        </SiteHeader>
      </div>

      <main className="relative">
        <section className="flex flex-col gap-7 px-5 pt-14 md:px-16 md:pt-[72px]">
          <span className="landing-rise flex h-[34px] items-center gap-2 self-start rounded-full border border-white/80 bg-white/70 px-3.5 font-mono text-xs font-medium tracking-[.06em] shadow-card backdrop-blur-md">
            <span aria-hidden="true" className="size-2 animate-live rounded-full bg-accent" />FOR TEAMS OF 3 TO 30
          </span>
          <h1 className="landing-rise display text-[clamp(64px,13.9vw,200px)] leading-[.8] tracking-[-.015em]" style={{ animationDelay: '80ms' }}>
            <span className="whitespace-nowrap">Plan it.</span> <span className="whitespace-nowrap">Write it.</span><br /><span className="font-accent text-link"><span className="whitespace-nowrap">Together,</span> <span className="whitespace-nowrap">live.</span></span>
          </h1>
          <div className="landing-rise flex flex-col gap-6 lg:flex-row lg:items-end lg:gap-10" style={{ animationDelay: '160ms' }}>
            <p className="max-w-[600px] text-[clamp(17px,1.5vw,21px)] leading-normal text-text2">
              Kanban boards, live notes, comments and notifications in one workspace. Everyone sees changes the moment they happen, and only what their role allows.
            </p>
            <span className="flex-1 max-lg:hidden" />
            <div className="flex flex-wrap gap-3">
              {signedIn
                ? <PillLink to="/home" variant="ink" size="lg">Open SyncSpace</PillLink>
                : <PillLink to="/signup" variant="ink" size="lg">Create a workspace</PillLink>}
              <a href="#how" className="inline-flex h-[60px] items-center rounded-full border border-white/80 bg-white/75 px-[30px] backdrop-blur-md text-[17px] font-semibold whitespace-nowrap text-ink shadow-card transition-[transform,box-shadow] duration-200 hover:-translate-y-px hover:shadow-float">See how it works</a>
            </div>
          </div>
        </section>

        <HeroDemo />

        <section aria-labelledby="problem-title" className={cx(section, 'grid items-start gap-10 lg:grid-cols-2 lg:gap-16')}>
          <div className="flex flex-col gap-4">
            <Eyebrow>The problem</Eyebrow>
            <h2 id="problem-title" className={h2}>Three tools.<br /><span className="font-accent text-muted">One lost thread.</span></h2>
          </div>
          <ol className="flex flex-col gap-3">
            {PROBLEMS.map(([title, text], i) => (
              <li key={title} className={cx(glass, 'landing-lift flex gap-[18px] px-6 py-[22px]')}>
                <span aria-hidden="true" className="display text-[44px] leading-[.9] text-primary">{String(i + 1).padStart(2, '0')}</span>
                <div><h3 className="mb-1 text-[19px] font-extrabold">{title}</h3><p className="leading-[1.55] text-text2">{text}</p></div>
              </li>
            ))}
          </ol>
        </section>

        <section id="how" aria-labelledby="how-title" className={cx(section, 'flex flex-col gap-9')}>
          <div className="flex flex-col gap-4">
            <Eyebrow>Getting started</Eyebrow>
            <h2 id="how-title" className={h2}>How it <span className="font-accent text-link">works</span></h2>
          </div>
          <ol className="grid gap-4 md:grid-cols-3">
            {STEPS.map((step, i) => (
              <li key={step.title} className={cx('landing-lift flex min-h-[240px] flex-col gap-3.5 rounded-[32px] border border-white/80 p-7 shadow-[0_12px_32px_rgba(75,50,195,.10)]', step.box)}>
                <span aria-hidden="true" className={cx('display text-[88px] leading-[.8]', step.num)}>{i + 1}</span>
                <h3 className={cx('text-[22px] font-extrabold', step.heading)}>{step.title}</h3>
                <p className={cx('leading-[1.55]', step.body)}>{step.text}</p>
              </li>
            ))}
          </ol>
        </section>

        <section id="features" aria-labelledby="features-title" className={cx(section, 'flex flex-col gap-9')}>
          <div className="flex flex-col gap-4">
            <Eyebrow>Features</Eyebrow>
            <h2 id="features-title" className={h2}>Everything the team <span className="font-accent text-link">touches</span></h2>
          </div>
          <div className="grid gap-4 lg:grid-cols-12">
            <div className={cx(glass, 'landing-lift flex flex-col gap-7 p-8 sm:flex-row lg:col-span-7')}>
              <div className="flex flex-1 flex-col gap-3">
                <h3 className="display text-[44px] leading-[.9]">Live Kanban</h3>
                <p className="leading-[1.55] text-text2">Drag with mouse, touch or keyboard. A card a teammate changed pulses once in their color. A rejected move rolls back and tells you why.</p>
              </div>
              <div aria-hidden="true" className="flex flex-col gap-2.5 rounded-panel bg-canvas/80 p-3.5 sm:w-[270px] sm:flex-none">
                <div className="relative rounded-card bg-surface px-3.5 py-3 text-[13.5px]" style={{ boxShadow: '0 0 0 3px var(--user-5)' }}>
                  <span className="absolute -top-2.5 right-3 rounded-full bg-[var(--user-5)] px-2 text-[11px] leading-5 font-bold text-on-user">Manish</span>
                  <div className="font-mono text-[11px] text-muted">TND-142</div>
                  <div className="mt-1 font-bold">Reconnect and replay queue</div>
                </div>
                <div className="flex items-center gap-2 rounded-full bg-panel py-1.5 pr-1.5 pl-3 text-xs text-on-panel">
                  <RotateCcw size={14} className="text-panel-danger" />Move rejected<span className="flex-1" />
                  <span className="h-[26px] rounded-full bg-accent px-2.5 text-[11.5px] leading-[26px] font-bold text-on-accent">Retry</span>
                </div>
              </div>
            </div>
            <div className="landing-lift flex flex-col gap-3 rounded-[32px] bg-solid p-8 text-on-primary shadow-[0_24px_60px_rgba(124,92,255,.30)] lg:col-span-5">
              <h3 className="display text-[44px] leading-[.9]">Live notes</h3>
              <p className="leading-[1.55]">Named cursors, slash menu, card embeds, version history, and offline edits that merge when you reconnect.</p>
            </div>
            {SMALL_FEATURES.map(({ icon: Icon, title, text }) => (
              <div key={title} className={cx(glass, 'landing-lift flex flex-col gap-3 p-7 lg:col-span-4')}>
                <span className="flex size-12 items-center justify-center rounded-2xl bg-primary-tint text-primary-ink"><Icon size={22} aria-hidden="true" /></span>
                <h3 className="display text-[32px] leading-[.9]">{title}</h3>
                <p className="leading-[1.55] text-text2">{text}</p>
              </div>
            ))}
          </div>
        </section>

        <section id="roles" aria-labelledby="roles-title" className={cx(section, 'grid items-start gap-12 xl:grid-cols-[420px_minmax(0,1fr)]')}>
          <div className="flex flex-col gap-4">
            <Eyebrow>Roles and permissions</Eyebrow>
            <h2 id="roles-title" className={h2}>Who can do <span className="font-accent text-link">what</span></h2>
            <p className="text-[17px] leading-[1.55] text-text2">The interface hides what you can't do. The server checks every request anyway.</p>
          </div>
          <div className={cx(glass, 'relative min-w-0 overflow-x-auto p-3 text-[15px]')}>
            <table className="w-full min-w-[620px] border-separate border-spacing-0">
              <thead>
                <tr className="eyebrow text-left text-[10.5px]">
                  {['Action', 'Owner/Admin', 'Member', 'Viewer'].map((h, i) => <th key={h} scope="col" className={cx('px-4 py-3 font-medium', i === 0 ? 'w-full' : 'w-[130px] whitespace-nowrap')}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {ROLES.map(([action, ...cells], row) => (
                  <tr key={action} className="h-14 font-semibold">
                    <th scope="row" className={cx('px-4 text-left font-semibold', row % 2 === 0 && 'rounded-l-[18px] bg-white/80')}>{action}</th>
                    {cells.map((value, i) => <td key={i} className={cx('px-4', row % 2 === 0 && 'bg-white/80', row % 2 === 0 && i === 2 && 'rounded-r-[18px]')}><Mark value={value} /></td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="ship" aria-labelledby="ship-title" className="landing-section mx-4 mt-24 flex flex-col gap-10 rounded-[40px] bg-[#0B1020] px-6 py-14 text-[#E6E9F5] shadow-[0_24px_60px_rgba(11,16,32,.25)] md:mx-8 md:mt-[140px] md:px-12 md:py-[72px]">
          <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:gap-10">
            <div className="flex flex-1 flex-col gap-4">
              <Eyebrow className="text-[#A3AAC4]">Delivery</Eyebrow>
              <h2 id="ship-title" className={cx(h2, 'text-white')}>How we <span className="font-accent text-accent">ship</span></h2>
            </div>
            <p className="max-w-[420px] leading-[1.55] text-[#A3AAC4]">Docker images, CI on every pull request, a staging environment with smoke checks, and rollback to the last good release.</p>
          </div>
          <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {PIPELINE.map(([step, title, text], i) => {
              const last = i === PIPELINE.length - 1;
              return (
                <li key={title} className={cx('flex flex-col gap-2.5 rounded-pane p-6', last ? 'bg-accent text-[#0B1020]' : 'bg-[#1C2440]')}>
                  <span className={cx('font-mono text-[11px]', last ? 'text-[#5C3A06]' : 'text-[#A3AAC4]')}>{step}</span>
                  <h3 className={cx('display text-[40px] leading-[.9]', !last && 'text-white')}>{title}</h3>
                  <p className={cx('text-sm leading-normal', last ? 'text-[#3D2604]' : 'text-[#A3AAC4]')}>{text}</p>
                </li>
              );
            })}
          </ol>
        </section>
      </main>

      <footer className="mx-4 mt-[120px] mb-8 flex flex-wrap items-center gap-x-6 gap-y-3 rounded-[36px] border border-white/80 bg-white/75 px-7 py-5 text-sm text-muted shadow-[0_12px_32px_rgba(75,50,195,.08)] backdrop-blur-md md:mx-8 md:rounded-full md:py-0 md:h-[72px]">
        <Logo />
        <span className="max-md:hidden">Real-Time Collaboration Platform (Project Management + Live Docs)</span>
        <span className="flex-1" />
        <Link to="/about" className="font-semibold text-muted hover:text-ink">About</Link>
        <AccountLinks />
      </footer>
    </div>
  );
}
