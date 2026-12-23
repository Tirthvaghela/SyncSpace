import { Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { z } from 'zod';
import Can from '../../components/Can.jsx';
import { Button, Dialog, ScreenState, Skeleton, StateCard } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { shortDate } from '../../lib/dates.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert, useZodForm } from '../auth/parts.jsx';
import Page from '../shell/Page.jsx';
import TemplatePicker from './TemplatePicker.jsx';

const schema = z.object({ name: z.string().trim().min(1, 'Name your board').max(80, 'Use up to 80 characters') });

function CreateBoardDialog({ onClose }) {
  const form = useZodForm(schema, { name: '' });
  const [template, setTemplate] = useState('sprint');
  const [error, setError] = useState(null);
  const navigate = useNavigate();
  const submit = form.handleSubmit(async ({ name }) => {
    setError(null);
    try {
      const board = await boardsApi.create({ name, template });
      navigate(`/b/${board.id}`);
    } catch (err) {
      setError(err.message);
    }
  });
  return (
    <Dialog title="New board" onClose={onClose} wide>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        {form.input('name', 'Board name', { 'data-autofocus': true })}
        <TemplatePicker value={template} onChange={setTemplate} />
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" busy={form.formState.isSubmitting} disabled={!form.formState.isValid}>Create board</Button></div>
      </form>
    </Dialog>
  );
}

export default function BoardsPage() {
  const { role, workspace, boardsChanged } = useWorkspaceStore();
  const canCreate = useCan('board:create');
  // Loaded again when the role changes or a board is shared or unshared with this person.
  const { status, data, error, reload } = useResource(boardsApi.list, [role, boardsChanged]);
  const [creating, setCreating] = useState(false);
  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="Boards" title="Boards" accent={data?.length || undefined} viewOnly={role === 'viewer'}
      actions={<Can action="board:create"><Button onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" />New board</Button></Can>}>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3"><Skeleton className="h-48" /><Skeleton className="h-48" /></div>}>
        {data && !data.length && <StateCard title="Nothing here yet" text={canCreate ? 'Create the first board for your team.' : 'No boards have been shared with you yet.'}>{canCreate && <Button onClick={() => setCreating(true)}>New board</Button>}</StateCard>}
        <div className="grid gap-4 px-1 pb-4 sm:grid-cols-2 xl:grid-cols-3">
          {data?.map(({ id, name, startDate, endDate, counts }) => {
            const [first, rest] = name.split(' · ');
            return (
              <Link key={id} to={`/b/${id}`} className="flex min-h-48 flex-col gap-3 rounded-pane bg-surface p-6 transition-shadow hover:shadow-float">
                <span className="eyebrow">{startDate ? `${shortDate(startDate)} – ${shortDate(endDate)}` : 'Board'}</span>
                <span className="display text-[40px] break-words">{first} {rest && <span className="text-primary">{rest}</span>}</span>
                <span className="mt-auto font-mono text-xs text-muted">{counts.done} of {counts.total} done</span>
                <span aria-hidden="true" className="h-2 overflow-hidden rounded-full bg-sunken"><span className="block h-full rounded-full bg-primary" style={{ width: `${counts.total ? (counts.done / counts.total) * 100 : 0}%` }} /></span>
              </Link>
            );
          })}
        </div>
      </ScreenState>
      {creating && <CreateBoardDialog onClose={() => setCreating(false)} />}
    </Page>
  );
}
