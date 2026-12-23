import { FileText, Plus } from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, Dialog, Field, inputClass, Panel, ScreenState, Skeleton, StateCard } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { timeLabel } from '../../lib/dates.js';
import { newMutationId } from '../../lib/ids.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { notesApi } from '../../services/api/notes.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert } from '../auth/parts.jsx';
import Page from '../shell/Page.jsx';
import PagesSidebar from './PagesSidebar.jsx';

// Live notes on every board I may open (GET /api/notes), newest first. Editors start new ones.
function NewNoteDialog({ boards, onClose }) {
  const navigate = useNavigate();
  const [boardId, setBoardId] = useState(boards[0]?.id ?? '');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const submit = async (e) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const { note } = await notesApi.create({ boardId, title, clientMutationId: newMutationId() });
      navigate(`/notes/${note.id}`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  };
  return (
    <Dialog title="New note" onClose={onClose}>
      <form onSubmit={submit} noValidate className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <Field label="Title">{(aria) => <input {...aria} data-autofocus value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className={inputClass} />}</Field>
        <Field label="Board">{(aria) => <select {...aria} value={boardId} onChange={(e) => setBoardId(e.target.value)} className={inputClass}>{boards.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>}</Field>
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button type="submit" busy={busy} disabled={busy || !title.trim() || !boardId}>Create note</Button></div>
      </form>
    </Dialog>
  );
}

export default function NotesPage() {
  const { workspace, role } = useWorkspaceStore();
  const canCreate = useCan('note:edit');
  const [creating, setCreating] = useState(false);
  const { status, data, error, reload } = useResource(async () => {
    const [{ notes }, boards] = await Promise.all([notesApi.list(), boardsApi.list()]);
    return { notes, boards, names: new Map(boards.map((b) => [b.id, b.name])) };
  }, [role]);

  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="Notes" title="Notes" viewOnly={role === 'viewer'}
      actions={canCreate && <Button onClick={() => setCreating(true)} disabled={!data?.boards.length}><Plus size={16} aria-hidden="true" />New note</Button>}>
      <div className="flex min-w-0 gap-4 pb-4">
      <PagesSidebar className="w-[250px] shrink-0 self-start max-lg:hidden" />
      <div className="min-w-0 flex-1">
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<Skeleton className="h-64" />}>
        {data && !data.notes.length && <StateCard title="No notes yet" text={canCreate ? 'Start a note for a board. Everyone who can open the board can read it, and editors can write in it together.' : 'Notes on boards shared with you will show here.'}>
          {canCreate && (data.boards.length
            ? <Button onClick={() => setCreating(true)}><Plus size={16} aria-hidden="true" />New note</Button>
            : <Link to="/boards" className="inline-flex min-h-11 items-center font-semibold text-link">Create a board first</Link>)}
        </StateCard>}
        {data?.notes.length > 0 && (
          <Panel className="px-3 pb-3">
            <ul aria-label="Notes" className="flex flex-col">
              {data.notes.map((note) => (
                <li key={note.id}>
                  <Link to={`/notes/${note.id}`} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-xl px-2.5 py-3 hover:bg-sunken">
                    <FileText size={18} className="text-muted" aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="block truncate font-bold">{note.title}</span>
                      <span className="block truncate text-[13px] text-muted">{data.names.get(note.boardId) ?? ''}{note.excerpt ? ` · ${note.excerpt}` : ''}</span>
                    </span>
                    <span className="font-mono text-[11px] text-muted uppercase">{timeLabel(note.updatedAt)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </Panel>
        )}
      </ScreenState>
      </div>
      </div>
      {creating && data && <NewNoteDialog boards={data.boards} onClose={() => setCreating(false)} />}
    </Page>
  );
}
