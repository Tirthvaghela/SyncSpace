import {
  Bell, CheckSquare, FileText, KanbanSquare, KeyRound, Lock, MessageSquare, QrCode, ScrollText, Search, ShieldCheck, Timer,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import { cx } from '../../components/ui/index.jsx';
import { useAuthStore } from '../../stores/authStore.js';
import { BackdropLines } from '../../components/Backdrop.jsx';
import '../auth/auth.css';
import { glass, PillLink, SiteHeader } from './parts.jsx';
import TeamRail from './TeamRail.jsx';
import './landing.css';

// Public About page at "/about": what SyncSpace is and why it exists, what is in it, how it is
// built and kept safe, and the team (TeamRail.jsx). The background is the log-in page's (a colour
// mesh with flowing lines, auth.css), fixed behind the page. Every statement here describes what
// the code does today (CLAUDE.md, README).

const h2 = 'display text-[clamp(44px,6vw,88px)]';

const FACTS = [
  ['25 days', 'From the first plan to a tested product'],
  ['5 people', 'Each owning one layer of the platform'],
  ['4 views', 'Board, table, calendar and timeline'],
  ['4 roles', 'Owner, Admin, Member and Viewer'],
];

const MODULES = [
  { icon: KanbanSquare, title: 'Boards', points: ['Kanban lists with drag and drop by mouse, touch or keyboard', 'Board, table, calendar and timeline views of the same cards', 'Sprint, bug triage and content calendar templates'] },
  { icon: CheckSquare, title: 'Cards', points: ['Descriptions, checklists, labels and priorities', 'Due dates, assignees and file attachments', 'Filters by assignee, priority and due date'] },
  { icon: FileText, title: 'Live notes', points: ['Documents edited together, with named cursors', 'A slash menu and cards embedded in the text', 'Version history, and edits kept while offline'] },
  { icon: MessageSquare, title: 'Collaboration', points: ['A comment thread on every card, with @mentions', 'See who is on a board right now', 'Every change reaches the team without a refresh'] },
  { icon: Bell, title: 'Notifications', points: ['An inbox for mentions and assignments', 'Reminders before a card is due', 'A setting for each kind of notification'] },
  { icon: Search, title: 'Search and focus', points: ['One search across cards, comments and notes', 'My tasks: everything assigned to you', 'An activity log of what changed and who changed it'] },
];

const STACK = [
  ['Interface', 'React · Vite · Tailwind CSS · Zustand', 'dnd-kit for drag and drop, TipTap for the editor.'],
  ['API', 'Node.js · Express · MongoDB Atlas', 'REST for every operation, validated and permission-checked on the server.'],
  ['Real-time', 'Socket.io · Yjs', 'Board events and presence over Socket.io; live notes merged by Yjs.'],
  ['Scaling', 'Redis (optional)', 'Shared rate limits and Socket.io events between server instances.'],
  ['Files', 'Cloudinary', 'Attachments uploaded from the browser with signed requests.'],
  ['Delivery', 'Docker · Nginx · GitHub Actions', 'Tests, a production build and container checks on every pull request.'],
];

const SECURITY = [
  { icon: ShieldCheck, text: 'Every request is checked on the server against the person’s role; the interface only hides what they can’t do.' },
  { icon: Lock, text: 'Sessions use a short-lived access token and an HttpOnly refresh cookie that can be revoked.' },
  { icon: Timer, text: 'After 20 minutes without activity, a session ends on its own.' },
  { icon: KeyRound, text: 'Accounts are verified by email, and every signed-in device can be seen and signed out.' },
  { icon: QrCode, text: 'Sign in on a computer by scanning a code with your phone, confirmed by matching a number.' },
  { icon: ScrollText, text: 'Rate limits on sign-in and email, and structured logs that never contain passwords or tokens.' },
];

function SectionHead({ id, eyebrow, title, text, className }) {
  return (
    <div className={cx('flex flex-col gap-4', className)}>
      <span className="eyebrow text-text2">{eyebrow}</span>
      <h2 id={id} className={h2}>{title}</h2>
      {text && <p className="max-w-[680px] text-[17px] leading-[1.6] text-text2">{text}</p>}
    </div>
  );
}

export default function AboutPage() {
  const signedIn = useAuthStore((s) => s.status === 'in');
  return (
    <div className="theme-light relative isolate min-h-dvh px-4 pt-4 pb-14 text-base text-ink md:px-8">
      <div aria-hidden="true" className="auth-mesh pointer-events-none fixed inset-0 -z-10"><BackdropLines /></div>
      <SiteHeader className="sticky top-4 z-30">
        <Link to="/" className="text-[15px] font-semibold text-text2 hover:text-ink max-sm:hidden">Overview</Link>
      </SiteHeader>

      <main className="relative flex flex-col gap-24 md:gap-32">
        <section aria-labelledby="about-title" className="flex flex-col gap-10 pt-14 md:px-8 md:pt-[72px]">
          <div className="flex flex-col gap-[18px]">
            <span className="landing-rise eyebrow text-text2">About SyncSpace · Team 3, MERN + DevOps, Weintern</span>
            <h1 id="about-title" className="landing-rise display text-[clamp(56px,10.4vw,150px)] leading-[.8]" style={{ animationDelay: '80ms' }}>
              Real-Time Collaboration <span className="font-accent text-link">Platform</span>
            </h1>
            <p className="landing-rise text-[clamp(18px,1.6vw,22px)] font-semibold text-text2" style={{ animationDelay: '140ms' }}>Project Management + Live Docs</p>
            <p className="landing-rise max-w-[760px] text-[18px] leading-[1.65] text-text2" style={{ animationDelay: '200ms' }}>
              SyncSpace is one workspace where a team plans its work and writes it down together. Kanban boards, shared notes, comments and notifications live side by side, and every change appears for everyone the moment it is made.
            </p>
          </div>
          <dl className="landing-rise grid gap-3 sm:grid-cols-2 lg:grid-cols-4" style={{ animationDelay: '280ms' }}>
            {FACTS.map(([value, label]) => (
              <div key={value} className={cx(glass, 'flex flex-col gap-1.5 px-6 py-5')}>
                <dt className="sr-only">{label}</dt>
                <dd className="display text-[48px] text-primary">{value}</dd>
                <dd className="text-[15px] leading-snug text-text2">{label}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="why-title" className="grid items-start gap-8 md:px-8 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16">
          <SectionHead id="why-title" eyebrow="Why we built it" title={<>One place, <span className="font-accent text-link">live</span></>} />
          <div className="grid gap-4 text-[17px] leading-[1.65] text-text2 sm:grid-cols-2">
            <div className={cx(glass, 'flex flex-col gap-3 p-7')}>
              <h3 className="text-[19px] font-extrabold text-ink">The problem</h3>
              <p>Teams juggle separate tools for tasks, notes and chat. Context gets lost between them, updates arrive late, and nobody is sure which version is current.</p>
            </div>
            <div className={cx(glass, 'flex flex-col gap-3 p-7')}>
              <h3 className="text-[19px] font-extrabold text-ink">Our answer</h3>
              <p>SyncSpace is one workspace with Kanban boards, live shared notes, comments and instant notifications, where each person sees exactly what their role allows.</p>
            </div>
          </div>
        </section>

        <section aria-labelledby="inside-title" className="flex flex-col gap-10 md:px-8">
          <SectionHead id="inside-title" eyebrow="What's inside" title={<>Everything in <span className="font-accent text-link">one workspace</span></>}
            text="Six parts that work as one: a change on a card shows up on the board, in the notes that embed it, in the inbox of the people it concerns and in the activity log." />
          <ul className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {MODULES.map(({ icon: Icon, title, points }) => (
              <li key={title} className={cx(glass, 'landing-lift flex flex-col gap-4 p-7')}>
                <span className="flex size-12 items-center justify-center rounded-2xl bg-primary-tint text-primary-ink"><Icon size={22} aria-hidden="true" /></span>
                <h3 className="display text-[34px]">{title}</h3>
                <ul className="flex flex-col gap-2 text-[15.5px] leading-[1.5] text-text2">
                  {points.map((point) => <li key={point} className="flex gap-2.5"><span aria-hidden="true" className="mt-[9px] size-1.5 shrink-0 rounded-full bg-primary" />{point}</li>)}
                </ul>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="built-title" className="flex flex-col gap-10 md:px-8">
          <SectionHead id="built-title" eyebrow="How it's built" title={<>The <span className="font-accent text-link">stack</span></>}
            text="A MERN application with real-time collaboration on top. The frontend and the API are separate and talk only over the network." />
          <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
            <ol className={cx(glass, 'flex flex-col p-3')}>
              {STACK.map(([layer, tech, text], i) => (
                <li key={layer} className={cx('grid gap-1 rounded-[22px] px-5 py-4 sm:grid-cols-[150px_minmax(0,1fr)] sm:gap-5', i % 2 === 0 && 'bg-white/70')}>
                  <span className="font-mono text-[12px] font-semibold tracking-[.06em] text-primary-ink uppercase sm:pt-1">{layer}</span>
                  <span className="flex flex-col gap-1">
                    <span className="text-[16.5px] font-bold">{tech}</span>
                    <span className="text-[15px] leading-[1.5] text-text2">{text}</span>
                  </span>
                </li>
              ))}
            </ol>
            <div className="flex flex-col gap-5 rounded-[32px] bg-[#0B1020] p-7 text-[#E6E9F5] shadow-[0_24px_60px_rgba(11,16,32,.25)] md:p-8">
              <h3 className="display text-[40px] text-white">Secure <span className="font-accent text-accent">by design</span></h3>
              <ul className="flex flex-col gap-4">
                {SECURITY.map(({ icon: Icon, text }) => (
                  <li key={text} className="flex gap-3.5 text-[15px] leading-[1.55] text-[#C9CEE2]">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-[#1C2440] text-accent"><Icon size={17} aria-hidden="true" /></span>
                    {text}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>

        <section aria-labelledby="team-title" className="flex flex-col gap-10 md:px-8">
          <SectionHead id="team-title" eyebrow="Meet the team · Team 3, Weintern" title={<>The people <span className="font-accent text-link">behind it</span></>}
            text="Five engineers, each owning one layer: the API, the database, the interface, real-time features and deployment. Pick up a badge to see what each person built." />
          <TeamRail />
        </section>

        <section aria-labelledby="next-title" className="flex flex-col gap-6 rounded-[40px] bg-[#0B1020] px-6 py-12 text-[#E6E9F5] shadow-[0_24px_60px_rgba(11,16,32,.25)] md:flex-row md:items-center md:px-12">
          <div className="flex flex-1 flex-col gap-3">
            <h2 id="next-title" className="display text-[clamp(40px,5vw,64px)] text-white">See it <span className="font-accent text-accent">working</span></h2>
            <p className="max-w-[520px] text-[17px] leading-[1.6] text-[#A3AAC4]">Boards, live notes, comments and notifications in one workspace, built by Team 3 at Weintern.</p>
          </div>
          <div className="flex flex-wrap gap-3">
            <PillLink to="/" variant="surface" size="lg">Product overview</PillLink>
            {signedIn
              ? <PillLink to="/home" size="lg">Open SyncSpace</PillLink>
              : <PillLink to="/signup" size="lg">Create a workspace</PillLink>}
          </div>
        </section>
      </main>
    </div>
  );
}
