import { Check, Plus, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useFieldArray } from 'react-hook-form';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { z } from 'zod';
import { Button, cx, Field, IconButton, inputClass } from '../../components/ui/index.jsx';
import { boardsApi } from '../../services/api/boards.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { INVITE_STATUS_TEXT } from '../../lib/inviteResults.js';
import { pendingInvite } from '../../lib/pendingInvite.js';
import { FormAlert, useZodForm } from '../auth/parts.jsx';
import TemplatePicker from '../boards/TemplatePicker.jsx';

const STEPS = ['Workspace', 'Invite', 'Template'];
const ROLES = ['member', 'admin', 'viewer'];
const workspaceSchema = z.object({
  name: z.string().trim().min(1, 'Name your workspace').max(60, 'Use up to 60 characters'),
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'Use lowercase letters, numbers and single hyphens').max(40, 'Use up to 40 characters'),
});
// Blank rows are allowed and skipped.
const inviteSchema = z.object({
  rows: z.array(z.object({ email: z.string().trim().refine((v) => !v || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v), 'Check this email address'), role: z.enum(ROLES) })),
});
const slugify = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

function WorkspaceStep({ onDone }) {
  const form = useZodForm(workspaceSchema, { name: '', slug: '' });
  const [error, setError] = useState(null);
  const { isValid, isSubmitting, dirtyFields } = form.formState;
  // The disabled button stops a double click, but two submits in one tick (a fast double
  // Enter) both get through before it re-renders, so only one request may be in flight.
  const sending = useRef(false);
  const submit = form.handleSubmit(async (values) => {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    try {
      await workspacesApi.create(values);
      onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      sending.current = false;
    }
  });
  const name = form.register('name', {
    onChange: (e) => { if (!dirtyFields.slug) form.setValue('slug', slugify(e.target.value), { shouldValidate: true }); },
  });
  return (
    <form onSubmit={submit} noValidate className="flex flex-1 flex-col gap-5">
      <h1 className="display text-[clamp(48px,7vw,96px)]">Name your <span className="text-primary">workspace</span></h1>
      <FormAlert>{error}</FormAlert>
      <Field label="Workspace name" error={form.formState.errors.name?.message}>{(aria) => <input {...aria} {...name} className={inputClass} />}</Field>
      {form.input('slug', 'Workspace URL', {}, { hint: 'Lowercase letters, numbers and hyphens' })}
      <div className="mt-auto flex justify-end"><Button type="submit" size="lg" busy={isSubmitting} disabled={!isValid}>Create workspace</Button></div>
    </form>
  );
}

// Each address gets its own result, shown after sending (onboarding has no toasts), so nobody is
// told an email went out when it did not.
function InviteResults({ results, onDone }) {
  return (
    <div className="flex flex-1 flex-col gap-4">
      <h1 className="display text-[clamp(48px,7vw,96px)]">Invitations</h1>
      <p className="text-base text-text2">{results.every((r) => r.status === 'invited') ? 'An invitation email is on its way to each of them.' : 'Emails went only to the people marked Invited. You can invite the others later from Members.'}</p>
      <ul aria-label="Invitation results" className="flex flex-col gap-2">
        {results.map((r) => (
          <li key={r.email} data-status={r.status} className="flex flex-wrap items-center justify-between gap-2 rounded-[18px] bg-soft px-4 py-3">
            <span className="font-semibold break-all">{r.email}</span>
            <span className={cx('text-[13px] font-semibold', r.status === 'invited' ? 'text-primary-ink' : r.status === 'failed' ? 'text-danger-ink' : 'text-muted')}>{INVITE_STATUS_TEXT[r.status] ?? r.status}</span>
          </li>
        ))}
      </ul>
      <div className="mt-auto flex justify-end"><Button size="lg" onClick={onDone}>Continue</Button></div>
    </div>
  );
}

function InviteStep({ onDone }) {
  const form = useZodForm(inviteSchema, { rows: [{ email: '', role: 'member' }, { email: '', role: 'member' }] });
  const { fields, append, remove } = useFieldArray({ control: form.control, name: 'rows' });
  const [error, setError] = useState(null);
  const [results, setResults] = useState(null);
  const sending = useRef(false);
  const { errors, isSubmitting } = form.formState;
  const count = form.watch('rows').filter((r) => r.email.trim()).length;
  const submit = form.handleSubmit(async ({ rows }) => {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    try {
      const { invitations = [] } = await workspacesApi.invite(rows.filter((r) => r.email));
      setResults(invitations);
    } catch (err) {
      setError(err.message);
    } finally {
      sending.current = false;
    }
  });
  if (results) return <InviteResults results={results} onDone={onDone} />;
  return (
    <form onSubmit={submit} noValidate className="flex flex-1 flex-col gap-4">
      <h1 className="display text-[clamp(48px,7vw,96px)]">Who's working <span className="text-primary">with you?</span></h1>
      <p className="mb-2 text-base text-text2">You're the Owner. Invite people now, or skip and do it later from Members.</p>
      <FormAlert>{error}</FormAlert>
      {fields.map((field, i) => (
        <div key={field.id} className="grid grid-cols-[minmax(0,1fr)_110px_44px] items-start gap-2 sm:grid-cols-[minmax(0,1fr)_160px_44px]">
          <div>
            <input aria-label={`Email ${i + 1}`} type="email" aria-invalid={Boolean(errors.rows?.[i]?.email)} {...form.register(`rows.${i}.email`)} className={inputClass} />
            {errors.rows?.[i]?.email && <p className="pt-1 text-[12.5px] font-semibold text-danger-ink">{errors.rows[i].email.message}</p>}
          </div>
          <select aria-label={`Role ${i + 1}`} {...form.register(`rows.${i}.role`)} className={cx(inputClass, 'font-semibold capitalize')}>{ROLES.map((r) => <option key={r} value={r}>{r[0].toUpperCase() + r.slice(1)}</option>)}</select>
          <IconButton label={`Remove row ${i + 1}`} onClick={() => remove(i)} disabled={fields.length === 1}><X size={17} /></IconButton>
        </div>
      ))}
      <button type="button" onClick={() => append({ email: '', role: 'member' })} className="flex min-h-11 items-center gap-1.5 self-start font-bold text-link"><Plus size={16} aria-hidden="true" />Add another</button>
      <div className="mt-auto flex flex-wrap justify-end gap-2"><Button variant="ghost" size="lg" onClick={onDone}>Skip for now</Button><Button type="submit" size="lg" busy={isSubmitting} disabled={!count || isSubmitting}>Send {count || ''} invite{count === 1 ? '' : 's'}</Button></div>
    </form>
  );
}

function TemplateStep({ onDone }) {
  const [template, setTemplate] = useState('sprint');
  const form = useZodForm(z.object({ name: z.string().trim().min(1, 'Name your board').max(80, 'Use up to 80 characters') }), { name: '' });
  const [error, setError] = useState(null);
  const submit = form.handleSubmit(async ({ name }) => {
    setError(null);
    try {
      onDone(await boardsApi.create({ name, template }));
    } catch (err) {
      setError(err.message);
    }
  });
  return (
    <form onSubmit={submit} noValidate className="flex flex-1 flex-col gap-6">
      <h1 className="display text-[clamp(48px,7vw,96px)]">Start your <span className="text-primary">first board</span></h1>
      <FormAlert>{error}</FormAlert>
      <TemplatePicker value={template} onChange={setTemplate} />
      <div className="mt-auto flex flex-wrap items-end gap-3">
        <div className="min-w-60 flex-1">{form.input('name', 'Board name', {})}</div>
        <Button type="submit" variant="ink" size="lg" busy={form.formState.isSubmitting} disabled={!form.formState.isValid}>Create board and open it</Button>
      </div>
    </form>
  );
}

export default function OnboardingPage() {
  const [hadWorkspace] = useState(() => Boolean(useWorkspaceStore.getState().workspace));
  const [step, setStep] = useState(0);
  const navigate = useNavigate();
  const load = () => useWorkspaceStore.getState().load();
  const [invite] = useState(pendingInvite);
  if (hadWorkspace) return <Navigate to="/home" replace />;
  return (
    <div className="flex min-h-dvh flex-col gap-4 p-4 lg:flex-row">
      <aside className="flex flex-col gap-7 rounded-modal bg-primary-tint p-6 lg:w-[360px] lg:shrink-0 lg:p-9">
        <span className="font-mono text-[11px] tracking-wider text-primary-ink">STEP {step + 1} OF 3</span>
        <ol className="flex gap-2 max-lg:flex-wrap lg:flex-col">
          {STEPS.map((name, i) => (
            <li key={name} aria-current={i === step ? 'step' : undefined} className={cx('flex items-center gap-3.5 rounded-[22px] p-2.5 lg:p-3.5', i === step && 'bg-surface')}>
              <span className={cx('flex size-10 items-center justify-center rounded-full font-mono', i < step ? 'bg-solid text-on-primary' : i === step ? 'bg-inverse text-on-inverse' : 'border-2 border-progress2 text-primary-ink')}>{i < step ? <Check size={18} aria-label="Done" /> : i + 1}</span>
              <span className={cx('display text-[clamp(22px,3vw,32px)]', i !== step && 'text-primary-ink')}>{name}</span>
            </li>
          ))}
        </ol>
        <div className="mt-auto flex flex-col gap-2 text-[13.5px] text-primary-ink max-lg:hidden"><span><b>Admin</b> manages members and settings.</span><span><b>Member</b> creates and edits boards, cards and notes.</span><span><b>Viewer</b> sees only the boards you share.</span></div>
      </aside>
      <main className="flex flex-1 flex-col rounded-modal bg-surface p-6 lg:px-16 lg:py-14">
        {invite && step === 0 && (
          <p role="status" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-[18px] bg-accent-tint px-4 py-3 text-[14px] text-warn">
            <span>You have an invitation waiting. Join that workspace instead of creating your own.</span>
            <Link to={invite} className="font-bold text-link">Open the invitation</Link>
          </p>
        )}
        {step === 0 && <WorkspaceStep onDone={() => setStep(1)} />}
        {step === 1 && <InviteStep onDone={() => setStep(2)} />}
        {step === 2 && <TemplateStep onDone={async (board) => { await load(); navigate(`/b/${board.id}`); }} />}
      </main>
    </div>
  );
}
