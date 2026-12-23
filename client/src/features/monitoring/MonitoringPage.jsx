import { Activity, AlertTriangle, BellRing, CheckCircle2, Database, FileWarning, HardDrive, RefreshCw, Server, Zap } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { cx, Skeleton, Spinner, StateCard } from '../../components/ui/index.jsx';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Page from '../shell/Page.jsx';

// Workspace monitoring (Phase 5), for owners and admins (route: 'monitoring:view'; the server
// refuses everyone else). Every figure is this workspace's own, from GET /api/workspace/monitoring
// (server/src/services/monitoringService.js); what the server can't know is shown as Unavailable or
// "Not measured yet", never as a made-up number. Refreshes every minute while the tab is visible,
// and on demand.
//
// Laid out exactly as the design reference (SyncSpace.html, "Monitoring", approved by Tirth): five
// metric cards; Socket latency beside Services; Deploys beside a dark log panel. The reference's
// sample figures (uptime, latency, error rate, deploys, server logs) have no source in SyncSpace,
// so those places show real figures where they exist and a styled "Not measured yet" state where
// they don't. Files and reminders, which the reference does not have, follow below.

export const REFRESH_MS = 60_000;

const BYTES = ['bytes', 'KB', 'MB', 'GB', 'TB'];
export function formatBytes(bytes) {
  if (!bytes) return '0 bytes';
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), BYTES.length - 1);
  const value = bytes / 1024 ** i;
  return `${i === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${BYTES[i]}`;
}
const count = (n) => n.toLocaleString('en-US');
const timeOf = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dateTimeOf = (iso) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const plural = (n, one, many) => `${count(n)} ${n === 1 ? one : many}`;

// ---------- the reference's parts ----------

const LABEL = 'font-mono text-[10.5px] font-medium tracking-[.06em] uppercase';
const META = 'font-mono text-[11px] font-medium uppercase text-muted';
const PANEL = 'flex min-w-0 flex-col rounded-[24px] px-5 py-[18px]';
const TITLE = 'display text-[24px]';

// The Services pills: Healthy (green), Degraded (amber), and grey for what isn't set up or known.
const PILLS = {
  ok: 'bg-[color:color-mix(in_srgb,var(--online)_18%,var(--surface))] text-ink',
  warn: 'bg-accent-tint text-warn',
  bad: 'bg-danger-tint text-danger-ink',
  off: 'bg-sunken text-muted',
};
const Pill = ({ tone, children }) => <span className={cx('inline-flex h-6 shrink-0 items-center rounded-full px-2.5 text-[12px] font-bold whitespace-nowrap', PILLS[tone])}>{children}</span>;

// A metric card: small mono label, big condensed value (with a small unit, as "42/181MS"), one line.
function Metric({ testId, title, value, unit, sub, variant = 'plain', live, className }) {
  const [card, head, big, foot] = {
    plain: ['bg-surface', 'text-muted', 'text-ink', 'text-muted'],
    dark: ['bg-panel text-on-panel', 'text-panel-muted', 'text-on-panel', 'text-panel-muted'],
    tint: ['bg-primary-tint', 'text-primary-ink', 'text-primary-ink', 'text-primary-ink font-semibold'],
    alert: ['bg-danger-tint', 'text-danger-ink', 'text-danger-ink', 'text-danger-ink font-semibold'],
  }[variant];
  return (
    <div data-testid={testId} className={cx('flex min-w-0 flex-col gap-1 rounded-[24px] px-[18px] py-4', card, className)}>
      <span className={cx(LABEL, 'flex items-center gap-1.5', head)}>
        {live && <span aria-hidden="true" className="size-[7px] animate-live rounded-full bg-accent" />}{title}
      </span>
      <span className={cx('display truncate text-[clamp(36px,3.3vw,48px)] leading-[.95]', big)}>
        {value}{unit && <>{' '}<span className="text-[0.46em] opacity-70">{unit}</span></>}
      </span>
      <span className={cx('line-clamp-2 text-[12.5px]', foot)}>{sub}</span>
    </div>
  );
}

function NotMeasured({ children, dark }) {
  return (
    <div className="flex flex-col gap-1">
      <span className={cx('display text-[22px]', dark ? 'text-panel-muted' : 'text-muted')}>Not measured yet</span>
      <span className={cx('text-[12.5px]', dark ? 'text-panel-muted' : 'text-muted')}>{children}</span>
    </div>
  );
}

// ---------- what needs attention, from the figures ----------

function issuesOf(data) {
  const a = data.attachments;
  const r = data.reminders;
  const issues = [];
  if (data.service.api !== 'ready') issues.push(['bad', 'The API is not ready: its database is not connected.']);
  if (a.deletions.overdue) issues.push(['bad', `${a.deletions.overdue} file ${a.deletions.overdue === 1 ? 'deletion is' : 'deletions are'} overdue. The cleanup job may not be running; tell Manish.`]);
  if (a.deletions.retrying) issues.push(['warn', `${a.deletions.retrying} file ${a.deletions.retrying === 1 ? 'deletion has' : 'deletions have'} failed and will be retried.`]);
  if (a.expiredUploadsOverdue) issues.push(['warn', `${a.expiredUploadsOverdue} expired ${a.expiredUploadsOverdue === 1 ? 'upload is' : 'uploads are'} waiting too long for cleanup.`]);
  if (r.status === 'available' && r.dueToday.failed) issues.push(['bad', `${r.dueToday.failed} of today's reminders failed after every attempt.`]);
  if (r.status === 'available' && r.retained.failed - r.dueToday.failed > 0) issues.push(['warn', `${r.retained.failed - r.dueToday.failed} earlier ${r.retained.failed - r.dueToday.failed === 1 ? 'reminder' : 'reminders'} failed in the last ${r.retainedDays} days.`]);
  return issues;
}

// Plain facts for the log panel's INFO lines, all from this answer.
function infoOf(data) {
  const { people, attachments: a, reminders: r } = data;
  const lines = [];
  if (people.connected.status === 'available') lines.push(`${plural(people.connected.people, 'person', 'people')} connected · ${plural(people.connected.tabs, 'open tab', 'open tabs')}`);
  lines.push(`${formatBytes(a.bytes)} stored in ${plural(a.files, 'file', 'files')} · ${plural(a.uploading, 'upload', 'uploads')} in progress`);
  if (r.status === 'available') lines.push(`${plural(r.dueToday.total, 'reminder', 'reminders')} due today · ${count(r.dueToday.sent)} sent`);
  return lines;
}

// ---------- row 1: the five cards ----------

function Metrics({ data, issues }) {
  const { connected } = data.people;
  const roles = Object.entries(data.people.byRole).filter(([, n]) => n).map(([role, n]) => `${n} ${role}${n === 1 ? '' : 's'}`).join(' · ');
  const [size, unit] = formatBytes(data.attachments.bytes).split(' ');
  const ready = data.service.api === 'ready';
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <Metric testId="mon-api" title="API status" value={ready ? 'Ready' : 'Down'} sub={ready ? 'Database connected' : 'Database not connected'} variant={ready ? 'plain' : 'alert'} />
      <Metric testId="mon-members" title="Workspace members" value={count(data.people.members)} sub={roles} />
      <Metric testId="mon-storage" title="Storage used" value={size} unit={unit} sub={plural(data.attachments.files, 'file', 'files')} />
      {connected.status === 'available'
        ? <Metric testId="mon-connected" title="Connected now" value={count(connected.people)} sub={plural(connected.tabs, 'open tab', 'open tabs')} variant="dark" live />
        : <Metric testId="mon-connected" title="Connected now" value="Unavailable" sub={connected.reason} variant="dark" />}
      <Metric testId="mon-attention" title="Needs attention" value={issues.length ? count(issues.length) : 'All clear'}
        sub={issues.length ? `${issues.length === 1 ? 'issue' : 'issues'} in the log below` : 'No issues found'}
        variant={issues.some(([tone]) => tone === 'bad') ? 'alert' : 'tint'} className="max-md:col-span-2" />
    </div>
  );
}

// ---------- row 2: Socket latency and Services ----------

function SocketLatency() {
  return (
    <section aria-labelledby="mon-latency" className={cx(PANEL, 'gap-2 bg-surface')}>
      <div className="flex items-center gap-3.5">
        <h2 id="mon-latency" className={cx(TITLE, 'flex-1')}>Socket latency</h2>
        <span className={cx(META, 'max-sm:hidden')}>Per workspace · not recorded</span>
      </div>
      {/* The reference's chart frame, with no line in it: nothing here is drawn from data SyncSpace doesn't keep. */}
      <div className="relative h-[150px] overflow-hidden rounded-[14px]">
        <svg aria-hidden="true" width="100%" height="150" preserveAspectRatio="none" viewBox="0 0 620 150" className="absolute inset-0">
          {[30, 70, 110, 146].map((y) => <line key={y} x1="0" y1={y} x2="620" y2={y} stroke="var(--line)" strokeWidth="1" strokeDasharray={y === 146 ? undefined : '4 6'} />)}
        </svg>
        <div className="absolute inset-0 flex items-center justify-center px-6 text-center">
          <NotMeasured>Socket latency isn't recorded for each workspace. Server-wide latency is in the operators' metrics.</NotMeasured>
        </div>
      </div>
    </section>
  );
}

function ServiceRow({ icon: Icon, name, detail, tone, status, testId }) {
  return (
    <div data-testid={testId} className={cx('flex h-10 items-center gap-2.5 rounded-[14px] px-3', tone === 'warn' || tone === 'bad' ? 'bg-accent-tint/60' : 'bg-soft')}>
      <Icon size={16} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate font-bold">{name}</span>
      {detail && <span className={cx(META, 'truncate max-sm:hidden')}>{detail}</span>}
      <Pill tone={tone}>{status}</Pill>
    </div>
  );
}

// The server's Redis connection (GET /api/workspace/monitoring, service.redis: its own state in
// server/src/config/redis.js). Not configured (no REDIS_URL), configured but not connected, and
// connected are told apart; a connection error is shown by its code only.
const REDIS_STATES = {
  'not-configured': { tone: 'off', status: 'Not configured', detail: 'No REDIS_URL · one instance' },
  connecting: { tone: 'warn', status: 'Connecting', detail: 'Configured' },
  connected: { tone: 'ok', status: 'Connected', detail: 'Configured' },
  reconnecting: { tone: 'warn', status: 'Reconnecting', detail: 'Configured · unavailable' },
  disconnected: { tone: 'bad', status: 'Disconnected', detail: 'Configured · unavailable' },
};
const REDIS_ERRORS = {
  ENOTFOUND: 'DNS lookup failed',
  EAI_AGAIN: 'DNS lookup failed',
  ECONNREFUSED: 'Connection refused',
  ECONNRESET: 'Connection reset',
  ETIMEDOUT: 'Timed out',
  EHOSTUNREACH: 'Host unreachable',
  ConnectionTimeoutError: 'Timed out',
};
function redisRow(redis) {
  const state = REDIS_STATES[redis?.status];
  if (!state) return { tone: 'off', status: 'Unknown', detail: null };
  const code = typeof redis.error === 'string' && redis.error ? redis.error : null;
  const detail = code && state.tone !== 'ok' && redis.status !== 'not-configured' ? `${REDIS_ERRORS[code] ?? 'Connection error'} (${code})` : state.detail;
  return { ...state, detail };
}

function Services({ data }) {
  const { service, people } = data;
  const ready = service.api === 'ready';
  const live = service.liveUpdates === 'available';
  const connected = people.connected.status === 'available' ? people.connected : null;
  const redis = redisRow(service.redis);
  return (
    <section aria-labelledby="mon-services" className={cx(PANEL, 'gap-1.5 bg-surface')}>
      <h2 id="mon-services" className={cx(TITLE, 'mb-1')}>Services</h2>
      <ServiceRow icon={Server} name="API" detail={ready ? 'Ready' : 'Not ready'} tone={ready ? 'ok' : 'bad'} status={ready ? 'Healthy' : 'Down'} />
      <ServiceRow icon={Database} name="MongoDB" detail={ready ? 'Connected' : 'Disconnected'} tone={ready ? 'ok' : 'bad'} status={ready ? 'Healthy' : 'Down'} />
      <ServiceRow icon={Zap} name="Redis" detail={redis.detail} tone={redis.tone} status={redis.status} testId="service-redis" />
      <ServiceRow icon={Activity} name="Sockets" detail={live && connected ? `${count(connected.tabs)} conns · ${plural(connected.people, 'person', 'people')}` : null}
        tone={live ? 'ok' : 'off'} status={live ? 'Healthy' : 'Unavailable'} />
    </section>
  );
}

// ---------- row 3: Deploys and the log panel ----------

// The stages of the real pipeline (.github/workflows/ci.yml and deploy.yml). SyncSpace doesn't read
// GitHub Actions, so they carry no times or results here.
const STAGES = ['Backend tests', 'Client build', 'Cypress', 'Docker images', 'Deploy'];

function Deploys() {
  return (
    <section aria-labelledby="mon-deploys" className={cx(PANEL, 'gap-3 bg-surface')}>
      <div className="flex items-center gap-3">
        <h2 id="mon-deploys" className={cx(TITLE, 'flex-1')}>Deploys</h2>
        <span className={cx(META, 'max-sm:hidden')}>GitHub Actions · not connected</span>
      </div>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-5 lg:grid-cols-3 xl:grid-cols-5">
        {STAGES.map((stage, i) => (
          <div key={stage} className={cx('flex min-w-0 flex-col gap-0.5 rounded-[16px] px-3 py-2.5', i === STAGES.length - 1 ? 'bg-panel text-on-panel max-sm:col-span-2 lg:max-xl:col-span-2' : 'bg-primary-tint')}>
            <span className={cx('truncate font-bold', i === STAGES.length - 1 ? 'text-on-panel' : 'text-primary-ink')}>{stage}</span>
            <span className={cx('font-mono text-[11px]', i === STAGES.length - 1 ? 'text-panel-muted' : 'text-primary-ink')}>—</span>
          </div>
        ))}
      </div>
      <NotMeasured>Pipeline runs and releases aren't reported to SyncSpace yet; they're in GitHub Actions and Render.</NotMeasured>
    </section>
  );
}

const LEVELS = [['all', 'All'], ['bad', 'Error'], ['warn', 'Warn'], ['info', 'Info']];
const LEVEL_TEXT = { bad: 'ERROR', warn: 'WARN', info: 'INFO' };
const LEVEL_COLOR = { bad: 'text-[color:var(--danger)]', warn: 'text-accent', info: 'text-panel-muted' };

// The reference's Logs panel. Its lines are this workspace's own findings, stamped with the time
// they were measured; server logs aren't stored or linked to a workspace, and it says so.
function Log({ data, issues }) {
  const [level, setLevel] = useState('all');
  const lines = [...issues, ...infoOf(data).map((text) => ['info', text])];
  const shown = lines.filter(([tone]) => level === 'all' || tone === level);
  return (
    <section aria-labelledby="mon-issues-title" className={cx(PANEL, 'gap-3 bg-panel text-on-panel')}>
      <div className="flex flex-wrap items-center gap-2">
        <h2 id="mon-issues-title" className={cx(TITLE, 'mr-auto')}>Needs attention</h2>
        <div role="group" aria-label="Show lines" className="flex gap-1">
          {LEVELS.map(([id, name]) => (
            <button key={id} type="button" aria-pressed={level === id} onClick={() => setLevel(id)}
              className={cx('h-7 rounded-full px-2.5 font-mono text-[11px] font-bold uppercase', level === id ? 'bg-accent text-on-accent' : 'bg-panel2 text-on-panel hover:opacity-80')}>
              {name}
            </button>
          ))}
        </div>
      </div>
      {issues.length ? (
        <ul data-testid="mon-issues" aria-label="Issues" className="sr-only">
          {issues.map(([, text]) => <li key={text}>{text}</li>)}
        </ul>
      ) : <p data-testid="mon-issues" className="sr-only">Nothing needs attention.</p>}
      <ul aria-label="Log" className="flex flex-col gap-1.5 font-mono text-[12.5px]">
        {!issues.length && (level === 'all' || level === 'info') && (
          <li className="flex items-center gap-2 font-sans text-[13.5px] font-semibold"><CheckCircle2 size={15} className="text-[color:var(--online)]" aria-hidden="true" />Nothing needs attention.</li>
        )}
        {shown.map(([tone, text]) => (
          <li key={text} className="flex items-start gap-3 leading-relaxed">
            <span className="w-[70px] shrink-0 text-panel-muted max-sm:hidden">{timeOf(data.generatedAt)}</span>
            <span className={cx('w-12 shrink-0 font-bold', LEVEL_COLOR[tone])}>{LEVEL_TEXT[tone]}</span>
            <span className="min-w-0">{text}</span>
          </li>
        ))}
        {!shown.length && issues.length > 0 && <li className="text-panel-muted">No {LEVEL_TEXT[level].toLowerCase()} lines.</li>}
      </ul>
      <div data-testid="mon-errors" className="mt-auto rounded-[16px] bg-panel2 px-4 py-3">
        <h3 className={cx(LABEL, 'mb-1 text-panel-muted')}>Recent errors</h3>
        {data.errors.status === 'unavailable' && <p className="text-[13px] text-panel-muted"><span className="font-bold text-on-panel">Unavailable.</span> {data.errors.reason}</p>}
      </div>
    </section>
  );
}

// ---------- below the reference: files and reminders ----------

function Stage({ testId, name, value, hint, tone }) {
  const ink = tone === 'bad' ? 'text-danger-ink' : tone === 'warn' ? 'text-warn' : 'text-primary-ink';
  return (
    <div data-testid={testId} className={cx('flex min-w-0 flex-col gap-0.5 rounded-[16px] px-3 py-2.5', tone === 'bad' ? 'bg-danger-tint' : tone === 'warn' ? 'bg-accent-tint' : 'bg-primary-tint')}>
      <span className={cx('truncate font-bold', ink)}>{name}</span>
      <span className={cx('display text-[26px] leading-none', ink)}>{count(value)}</span>
      <span className="truncate font-mono text-[10.5px] text-text2">{hint}</span>
    </div>
  );
}
const attention = (n, tone) => (n > 0 ? tone : undefined);

function Files({ data }) {
  const a = data.attachments;
  return (
    <section aria-labelledby="mon-files" className={cx(PANEL, 'gap-3 bg-surface')}>
      <div className="flex items-center gap-2.5">
        <HardDrive size={17} aria-hidden="true" className="text-primary" />
        <h2 id="mon-files" className={cx(TITLE, 'flex-1')}>Files and storage</h2>
        <span className={META}>{formatBytes(a.bytes)} · {plural(a.files, 'file', 'files')}</span>
      </div>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-5">
        <Stage testId="mon-uploading" name="Uploading" value={a.uploading} hint="Unconfirmed" />
        <Stage testId="mon-expired" name="Expired" value={a.expiredUploads} tone={attention(a.expiredUploadsOverdue, 'warn')} hint={a.expiredUploadsOverdue ? `${count(a.expiredUploadsOverdue)} too long` : 'Auto cleanup'} />
        <Stage testId="mon-deletions" name="Deletions" value={a.deletions.pending} hint="At Cloudinary" />
        <Stage testId="mon-retrying" name="Retrying" value={a.deletions.retrying} tone={attention(a.deletions.retrying, 'warn')} hint="Failed once+" />
        <Stage testId="mon-overdue" name="Overdue" value={a.deletions.overdue} tone={attention(a.deletions.overdue, 'bad')} hint="5+ min late" />
      </div>
      {a.problems.length > 0 ? (
        <ul aria-label="Deletions that need a look" className="flex flex-col">
          {a.problems.map((p, i) => (
            <li key={`${i}-${p.fileName}`} data-testid="mon-problem" className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2.5 text-[13px] first:border-t-0">
              <FileWarning size={15} aria-hidden="true" className="shrink-0 text-muted" />
              <span className="min-w-0 flex-1 truncate font-bold" title={p.fileName}>{p.fileName}</span>
              <span className={META}>{p.attempts ? `${p.attempts} failed ${p.attempts === 1 ? 'attempt' : 'attempts'}` : 'Not tried yet'}</span>
              {p.nextAttemptAt && <span className="text-[12px] text-muted">next try {dateTimeOf(p.nextAttemptAt)}</span>}
              <Pill tone={p.attempts ? 'warn' : 'bad'}>{p.attempts ? 'Retrying' : 'Overdue'}</Pill>
              {p.lastError && <span className="basis-full pl-[27px] font-mono text-[11.5px] break-words text-danger-ink">{p.lastError}</span>}
            </li>
          ))}
        </ul>
      ) : <p className="text-[13px] text-muted">No deletions need a look.</p>}
    </section>
  );
}

const SEGMENTS = [['sent', 'Sent', 'bg-primary'], ['inProgress', 'In progress', 'bg-[color:var(--faint)]'], ['failed', 'Failed', 'bg-danger'], ['skipped', 'Skipped', 'bg-strong'], ['expired', 'Expired', 'bg-accent']];
const ALL_FIGURES = [['total', 'Total'], ...SEGMENTS.map(([key, name]) => [key, name])];

function Figures({ figures, testId, title }) {
  return (
    <div data-testid={testId} className="flex flex-col gap-2">
      <h3 className={cx(LABEL, 'text-muted')}>{title}</h3>
      <dl className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
        {ALL_FIGURES.map(([key, name]) => (
          <div key={key} className="flex min-w-0 flex-col rounded-[14px] bg-soft px-3 py-2">
            <dt className="truncate text-[11.5px] font-semibold text-text2">{name}</dt>
            <dd className={cx('display text-[26px] leading-none', key === 'failed' && figures.failed ? 'text-danger-ink' : 'text-ink')}>{count(figures[key])}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function Reminders({ data }) {
  const r = data.reminders;
  const today = r.status === 'available' ? r.dueToday : null;
  return (
    <section aria-labelledby="mon-reminders" className={cx(PANEL, 'gap-3 bg-surface')}>
      <div className="flex items-center gap-2.5">
        <BellRing size={17} aria-hidden="true" className="text-primary" />
        <h2 id="mon-reminders" className={cx(TITLE, 'flex-1')}>Due-date reminders</h2>
        {today && <span className={META}>Today · {r.today}</span>}
      </div>
      {!today ? <p className="text-[13px] text-muted"><span className="font-bold text-ink">Unavailable.</span> {r.reason}</p> : (
        <>
          {/* Today's reminders by status, as shares of one bar: today's records, not history. */}
          <div role="img" aria-label={`Today's reminders: ${SEGMENTS.map(([key, name]) => `${today[key]} ${name.toLowerCase()}`).join(', ')}`} className="flex h-3.5 overflow-hidden rounded-full bg-sunken">
            {today.total > 0 && SEGMENTS.map(([key, , color]) => today[key] > 0 && <span key={key} className={color} style={{ width: `${(today[key] / today.total) * 100}%` }} />)}
          </div>
          <Figures testId="mon-reminders-today" title={`Today (${r.today})`} figures={today} />
          <Figures testId="mon-reminders-retained" title={`Last ${r.retainedDays} days`} figures={r.retained} />
          {!r.createdForToday && <p className="text-[12.5px] text-muted">Today's reminders are made each morning at the scheduled hour, and that hour hasn't come yet.</p>}
        </>
      )}
    </section>
  );
}

function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading monitoring" className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-[108px] rounded-[24px]" />)}</div>
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]"><Skeleton className="h-60 rounded-[24px]" /><Skeleton className="h-60 rounded-[24px]" /></div>
    </div>
  );
}

export default function MonitoringPage() {
  const workspace = useWorkspaceStore((s) => s.workspace);
  // status: loading | ready | error. A failed refresh keeps the last figures and says so.
  const [state, setState] = useState({ status: 'loading', data: null, error: null, refreshing: false });
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    setState((s) => ({ ...s, refreshing: true }));
    try {
      const data = await workspacesApi.monitoring();
      if (mine === turn.current) setState({ status: 'ready', data, error: null, refreshing: false });
    } catch (error) {
      // Never keep showing figures this person may no longer see.
      const gone = [401, 403, 404].includes(error.status);
      if (mine === turn.current) setState((s) => (s.data && !gone ? { ...s, error: error.message, refreshing: false } : { status: 'error', data: null, error: error.message, refreshing: false }));
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, REFRESH_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      turn.current += 1; // answers arriving after leaving are dropped
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [load]);

  const { status, data, error, refreshing } = state;
  const issues = data ? issuesOf(data) : [];
  return (
    <Page crumb={workspace ? 'Admin' : 'SyncSpace'} page="Monitoring" title="Monitoring"
      actions={(
        <div className="flex flex-wrap items-end gap-3">
          {data && (
            // Where the reference says SAMPLE DATA: the real states of this answer.
            <span data-testid="mon-service" className="mb-1.5 inline-flex h-7 items-center rounded-full bg-accent-tint px-3 font-mono text-[11px] font-semibold tracking-wide text-warn uppercase">
              API {data.service.api === 'ready' ? 'ready' : 'not ready'} · Live updates {data.service.liveUpdates}
            </span>
          )}
          {/* Where the reference has its 1h–30d switch: there is no history to switch, so the time of
              these figures and Refresh, in the same white pill. */}
          <div className="flex items-center gap-1 rounded-full bg-surface p-1 text-[13px] font-semibold">
            {data && <span data-testid="mon-updated" className="px-3 text-muted">Updated {timeOf(data.generatedAt)}</span>}
            <button type="button" onClick={load} disabled={refreshing} aria-busy={refreshing || undefined}
              className="flex h-9 items-center gap-1.5 rounded-full bg-inverse px-3.5 text-on-inverse disabled:opacity-70">
              {refreshing ? <Spinner /> : <RefreshCw size={14} aria-hidden="true" />}Refresh
            </button>
          </div>
        </div>
      )}>
      <div className="flex flex-col gap-3 pb-6">
        {status === 'loading' && <Loading />}
        {status === 'error' && <StateCard role="alert" title="Couldn't load monitoring" text={error}><button type="button" onClick={load} className="h-11 rounded-full bg-solid px-[18px] text-sm font-semibold text-on-primary">Try again</button></StateCard>}
        {data && (
          <>
            {error && <div role="alert" className="flex items-center gap-2 rounded-[16px] bg-danger-tint px-4 py-3 text-[13px] font-semibold text-danger-ink"><AlertTriangle size={15} aria-hidden="true" />Couldn't refresh: {error} Showing the figures from {timeOf(data.generatedAt)}.</div>}
            <Metrics data={data} issues={issues} />
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
              <SocketLatency />
              <Services data={data} />
            </div>
            <div className="grid gap-3 lg:grid-cols-2">
              <Deploys />
              <Log data={data} issues={issues} />
            </div>
            <div className="grid gap-3 lg:grid-cols-2 lg:items-start">
              <Files data={data} />
              <Reminders data={data} />
            </div>
          </>
        )}
      </div>
    </Page>
  );
}
