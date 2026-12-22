import { ChevronDown, Pencil, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { cx, inputClass, Skeleton } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { newMutationId } from '../../lib/ids.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { notesApi } from '../../services/api/notes.js';
import { toast } from '../../stores/uiStore.js';

// Pages: the live notes I may open, grouped by their board (GET /api/notes and /api/boards; the
// server decides what is listed). Editors add a page to a board and rename pages inline with the
// existing endpoints. It reloads when the open note or `version` changes, and after its own
// changes; other people's new pages appear on the next load (there is no live event for them).
function InlineInput({ label, initial = '', onDone, onCancel }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (save) => {
    if (done.current) return;
    done.current = true;
    const text = value.replace(/\s+/g, ' ').trim();
    if (save && text && text !== initial) onDone(text);
    else onCancel();
  };
  return (
    <input autoFocus aria-label={label} value={value} maxLength={120} onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') { e.stopPropagation(); finish(false); } }}
      onBlur={() => finish(true)} className={cx(inputClass, 'h-9 text-[13.5px]')} />
  );
}

export default function PagesSidebar({ currentId = null, version = 0, onRenamed, className }) {
  const navigate = useNavigate();
  const canCreate = useCan('note:edit');
  const [refresh, setRefresh] = useState(0);
  const { status, data, error, reload } = useResource(async () => {
    const [{ notes }, boards] = await Promise.all([notesApi.list(), boardsApi.list()]);
    return { notes, boards };
  }, [currentId, version, refresh]);
  const [open, setOpen] = useState({}); // boardId -> expanded
  const [adding, setAdding] = useState(null); // boardId
  const [renaming, setRenaming] = useState(null); // noteId

  const groups = useMemo(() => (data ? data.boards.map((board) => ({
    board,
    notes: data.notes.filter((n) => n.boardId === board.id).sort((a, b) => a.title.localeCompare(b.title)),
  })) : []), [data]);
  // The open note's board starts expanded; with no note open, every board with pages does.
  useEffect(() => {
    if (!data) return;
    const current = data.notes.find((n) => n.id === currentId);
    setOpen((was) => {
      const next = { ...was };
      groups.forEach(({ board, notes }) => {
        if (next[board.id] === undefined) next[board.id] = current ? current.boardId === board.id : notes.length > 0;
      });
      if (current) next[current.boardId] = true;
      return next;
    });
  }, [data, currentId, groups]);

  const create = async (boardId, title) => {
    setAdding(null);
    try {
      const { note } = await notesApi.create({ boardId, title, clientMutationId: newMutationId() });
      setRefresh((n) => n + 1);
      navigate(`/notes/${note.id}`);
    } catch (err) {
      toast({ err: true, text: `Couldn't add the page. ${err.message}` });
    }
  };
  const rename = async (note, title) => {
    setRenaming(null);
    try {
      const { note: renamed } = await notesApi.rename(note.id, { title, clientMutationId: newMutationId() });
      setRefresh((n) => n + 1);
      onRenamed?.(renamed);
    } catch (err) {
      toast({ err: true, text: `Couldn't rename the page. ${err.message}` });
    }
  };

  return (
    <nav aria-label="Pages" data-testid="pages-sidebar" className={cx('flex min-h-0 flex-col gap-1 overflow-y-auto rounded-[24px] bg-surface/55 px-3 py-4', className)}>
      <h2 className="display px-2 pb-2 text-[22px]">Pages</h2>
      {status === 'loading' && !data && <div className="flex flex-col gap-2 px-2"><Skeleton className="h-8" /><Skeleton className="h-8" /><Skeleton className="h-8" /></div>}
      {status === 'error' && (
        <p role="alert" className="px-2 text-[13px] text-danger-ink">{error} <button type="button" onClick={reload} className="font-semibold underline">Try again</button></p>
      )}
      {data && !groups.length && <p className="px-2 text-[13px] text-muted">No boards yet. Pages belong to a board.</p>}
      {groups.map(({ board, notes }) => {
        const expanded = Boolean(open[board.id]);
        return (
          <section key={board.id} aria-label={board.name} data-board-id={board.id} className="flex flex-col">
            <div className="flex items-center">
              <button type="button" aria-expanded={expanded} onClick={() => setOpen({ ...open, [board.id]: !expanded })}
                className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 rounded-xl px-2 text-left font-mono text-[11px] tracking-[.06em] text-text2 uppercase hover:bg-sunken">
                <ChevronDown size={14} aria-hidden="true" className={cx('shrink-0 transition-transform', !expanded && '-rotate-90')} />
                <span className="truncate" title={board.name}>{board.name}</span>
                <span className="ml-auto pl-1 text-muted">{notes.length}</span>
              </button>
              {canCreate && (
                <button type="button" aria-label={`Add a page to ${board.name}`} onClick={() => { setOpen({ ...open, [board.id]: true }); setAdding(board.id); }}
                  className="flex size-9 shrink-0 items-center justify-center rounded-xl text-text2 hover:bg-sunken"><Plus size={15} /></button>
              )}
            </div>
            {expanded && (
              <ul className="flex flex-col gap-0.5 pb-1">
                {notes.map((note) => (
                  <li key={note.id} className="group flex items-center">
                    {renaming === note.id ? (
                      <div className="flex-1 py-0.5 pl-5"><InlineInput label={`Rename ${note.title}`} initial={note.title} onDone={(title) => rename(note, title)} onCancel={() => setRenaming(null)} /></div>
                    ) : (
                      <>
                        <Link to={`/notes/${note.id}`} aria-current={note.id === currentId ? 'page' : undefined} title={note.title}
                          className={cx('flex min-h-[38px] min-w-0 flex-1 items-center rounded-xl py-1 pr-2 pl-6 text-[13.5px]',
                            note.id === currentId ? 'bg-surface font-bold shadow-card' : 'font-medium text-text2 hover:bg-sunken')}>
                          <span className="truncate">{note.title}</span>
                        </Link>
                        {note.canEdit && (
                          <button type="button" aria-label={`Rename ${note.title}`} onClick={() => setRenaming(note.id)}
                            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted opacity-0 group-hover:opacity-100 focus:opacity-100 hover:bg-sunken max-lg:opacity-100"><Pencil size={13} /></button>
                        )}
                      </>
                    )}
                  </li>
                ))}
                {adding === board.id && (
                  <li className="py-0.5 pl-5"><InlineInput label={`New page in ${board.name}`} onDone={(title) => create(board.id, title)} onCancel={() => setAdding(null)} /></li>
                )}
                {!notes.length && adding !== board.id && <li className="py-1 pl-6 text-[12.5px] text-muted">No pages yet</li>}
              </ul>
            )}
          </section>
        );
      })}
    </nav>
  );
}
