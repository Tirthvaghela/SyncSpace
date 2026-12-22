import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Check, History, Maximize2, Minimize2, PanelLeft, Trash2, Users } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, cx, Dialog, inputClass, Panel, Popover, PriorityPill, ScreenState, SectionTitle, Skeleton, StateCard } from '../../components/ui/index.jsx';
import { stamp } from '../../lib/dates.js';
import { newMutationId } from '../../lib/ids.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { notesApi } from '../../services/api/notes.js';
import { openNoteSession } from '../../services/realtime/noteSession.js';
import { useAuthStore } from '../../stores/authStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert } from '../auth/parts.jsx';
import Page from '../shell/Page.jsx';
import { CardEmbed, CardEmbedContext } from './CardEmbed.jsx';
import PagesSidebar from './PagesSidebar.jsx';
import SlashMenu from './SlashMenu.jsx';

// One live note: TipTap on a shared Yjs document (services/realtime/noteSession.js), with the
// others' cursors, a saving state, the title, history and deletion. What may be done follows the
// note's board (canEdit and canDelete from the server, and live role changes). Around it: the
// Pages sidebar, a top bar, Focus mode, "/" to insert blocks and card embeds from this board.
const STATUS = {
  connecting: ['Connecting…', 'text-muted'],
  saving: ['Saving…', 'text-muted'],
  saved: ['All changes saved', 'text-primary-ink'],
  // Kept only in this tab's memory until the connection is back: closing the tab loses them.
  offline: ['Offline. Reconnecting… Your changes stay in this tab and are sent when you reconnect. Keep the tab open.', 'text-warn'],
  revoked: ['You no longer have access to this note.', 'text-danger-ink'],
  deleted: ['This note was deleted.', 'text-danger-ink'],
  error: ['', 'text-danger-ink'],
};

// "just now", "4 min ago", then the time: for moments this tab saw happen.
function ago(date, now) {
  const seconds = Math.max(0, Math.round((now - date) / 1000));
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  return stamp(date.toISOString());
}
function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

// TipTap draws a cursor only in a #rrggbb colour: anything else becomes transparent, so the
// caret line vanishes and the name is left as dark text on the page (unreadable on the dark
// theme). Members' colours are CSS variables (var(--user-1)…, tokens.css, hex in both themes),
// so the cursor gets the hex value the variable stands for.
const HEX = /^#[0-9a-f]{6}$/i;
function caretColor(color) {
  if (HEX.test(color ?? '')) return color;
  const name = /^var\((--[\w-]+)\)$/.exec(color ?? '')?.[1];
  const value = name ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() : '';
  return HEX.test(value) ? value : '#7C5CFF'; // the brand colour, if a value is ever not hex
}

function Editor({ session, live, me, keys }) {
  const editor = useEditor({
    extensions: [
      StarterKit.configure({ undoRedo: false }), // Yjs keeps the undo history
      Collaboration.configure({ document: session.doc }),
      CollaborationCaret.configure({ provider: { awareness: session.awareness }, user: { name: me.name, color: caretColor(me.color) } }),
      CardEmbed,
    ],
    editable: false,
    editorProps: {
      attributes: { 'aria-label': 'Note', role: 'textbox', 'aria-multiline': 'true', class: 'min-h-[50vh] outline-none' },
      // The slash menu sees keys first while it is open.
      handleKeyDown: (view, event) => Boolean(keys.slash.current?.(event)),
    },
  }, [session]);
  const editable = live.canEdit && !['revoked', 'deleted', 'error'].includes(live.status);
  useEffect(() => { editor?.setEditable(editable); }, [editor, editable]);
  useEffect(() => { keys.editor.current = editor; }, [editor, keys]);
  return (
    <div className="note-editor text-[17px] leading-[1.7]">
      <EditorContent editor={editor} />
      <SlashMenu editor={editor} keys={keys.slash} onCard={keys.onCard} />
    </div>
  );
}

// Who else has this note open, from their awareness (name and colour). These are what each
// person's browser reports: not checked by the server, so never shown as verified identities.
function useCollaborators(session, myClientId) {
  const [people, setPeople] = useState([]);
  useEffect(() => {
    if (!session) return undefined;
    const read = () => setPeople([...session.awareness.getStates()].filter(([id, s]) => id !== myClientId && s.user?.name).map(([id, s]) => ({ id, ...s.user })));
    read();
    session.awareness.on('change', read);
    return () => session.awareness.off('change', read);
  }, [session, myClientId]);
  return people;
}

function HistoryPanel({ noteId, canRestore, onRestored }) {
  const { status, data, error, reload } = useResource(() => notesApi.history(noteId), [noteId]);
  const [confirming, setConfirming] = useState(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(null);
  const restore = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await notesApi.restore(noteId, confirming.id, newMutationId());
      toast({ text: `Restored the version from ${stamp(confirming.createdAt)}` });
      setConfirming(null);
      onRestored();
      reload();
    } catch (err) {
      setFailure(err.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel className="flex flex-col gap-2">
      <SectionTitle>History</SectionTitle>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<Skeleton className="h-24" />}>
        {data && !data.snapshots.length && <p className="text-[13px] text-muted">Versions are saved every 10 minutes while the note is edited.</p>}
        <ul aria-label="Versions" className="flex flex-col gap-1">
          {data?.snapshots.map((s) => (
            <li key={s.id} className="flex items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-sunken">
              <span className="min-w-0 flex-1"><span className="block font-mono text-xs">{stamp(s.createdAt)}{s.reason === 'restore' ? ' · before a restore' : ''}</span><span className="block truncate text-[13px] text-muted">{s.excerpt || 'Empty'}</span></span>
              {canRestore && <Button size="sm" variant="ghost" onClick={() => setConfirming(s)}>Restore</Button>}
            </li>
          ))}
        </ul>
      </ScreenState>
      {confirming && (
        <Dialog title="Restore this version?" onClose={() => setConfirming(null)}>
          <div className="flex flex-col gap-4">
            <FormAlert>{failure}</FormAlert>
            <p className="text-text2">The note will show the version from {stamp(confirming.createdAt)} for everyone. The current text is kept in the history first.</p>
            <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setConfirming(null)}>Cancel</Button><Button busy={busy} disabled={busy} onClick={restore}>Restore</Button></div>
          </div>
        </Dialog>
      )}
    </Panel>
  );
}

// Choosing a card of this note's board to embed. Only this board's cards are offered.
function CardPicker({ cards, status, onPick, onClose }) {
  const [query, setQuery] = useState('');
  const find = (text) => cards.filter((c) => `${c.id} ${c.title}`.toLowerCase().includes(text.trim().toLowerCase())).slice(0, 50);
  const shown = find(query);
  return (
    <Dialog title="Embed a card" onClose={onClose}>
      <div className="flex flex-col gap-3">
        {/* Enter takes the first match for what is in the box now, not for the last render. */}
        <input data-autofocus aria-label="Find a card on this board" placeholder="Search this board's cards" value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { const first = e.key === 'Enter' && find(e.currentTarget.value)[0]; if (first) { e.preventDefault(); onPick(first.id); } }} className={inputClass} />
        {status === 'loading' && <Skeleton className="h-24" />}
        {status === 'error' && <p role="alert" className="text-[13px] text-danger-ink">Couldn't load this board's cards.</p>}
        {status === 'ready' && !shown.length && <p className="text-[13px] text-muted">{cards.length ? 'No card matches.' : 'This board has no cards yet.'}</p>}
        <ul aria-label="Cards on this board" className="flex max-h-[320px] flex-col gap-1 overflow-y-auto">
          {shown.map((c) => (
            <li key={c.id}>
              <button type="button" onClick={() => onPick(c.id)} className="flex min-h-11 w-full items-center gap-2.5 rounded-xl px-2.5 text-left hover:bg-sunken">
                <span className="shrink-0 font-mono text-xs text-text2">{c.id}</span><span className="min-w-0 flex-1 truncate font-semibold">{c.title}</span><PriorityPill value={c.priority} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}

// The cards of the note's board (GET /api/boards/:id, which checks access), for embeds.
function useBoardCards(boardId) {
  const [state, setState] = useState({ status: 'loading', cards: [] });
  const load = useCallback(async () => {
    if (!boardId) return;
    try {
      const { cards } = await boardsApi.get(boardId);
      setState({ status: 'ready', cards });
    } catch {
      setState((s) => (s.status === 'ready' ? s : { status: 'error', cards: [] }));
    }
  }, [boardId]);
  useEffect(() => {
    load();
    window.addEventListener('focus', load); // back from the board: show what changed there
    return () => window.removeEventListener('focus', load);
  }, [load]);
  return { ...state, reload: load };
}

export default function NoteEditorPage() {
  const { noteId } = useParams();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const { workspace, role, members } = useWorkspaceStore();
  const { status, data, error, reload, setData } = useResource(() => notesApi.get(noteId), [noteId, role]);
  const note = data?.note;
  const [session, setSession] = useState(null);
  const [live, setLive] = useState({ status: 'connecting', canEdit: false, error: null, unsaved: 0 });
  const [title, setTitle] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState(null);
  const [focus, setFocus] = useState(false);
  const [showPages, setShowPages] = useState(false); // below desktop width
  const [picking, setPicking] = useState(false);
  const [pagesVersion, setPagesVersion] = useState(0);
  // The last change this tab knows of: from the server at load, then confirmed saves and edits
  // arriving from others. Never guessed: unknown stays unknown.
  const [lastChange, setLastChange] = useState(null); // { by: userId | 'other', at: Date }
  const people = useCollaborators(session, session?.doc.clientID);
  const now = useNow();
  const keys = { slash: useRef(null), editor: useRef(null), onCard: () => setPicking(true) };
  const board = useBoardCards(note?.boardId);
  const embeds = useMemo(() => ({
    status: board.status,
    cards: new Map(board.cards.map((c) => [c.id, c])),
    open: (cardId) => navigate(`/b/${note?.boardId}/c/${cardId}`),
  }), [board.status, board.cards, navigate, note?.boardId]);

  useEffect(() => { if (note) setTitle(note.title); }, [note]);
  useEffect(() => { setLastChange(null); setFocus(false); }, [noteId]);
  useEffect(() => {
    if (!note) return undefined;
    let current = null;
    let closed = false;
    openNoteSession(noteId, { onChange: setLive, canEdit: note.canEdit }).then((s) => {
      if (closed) { s.close(); return; }
      current = s;
      setSession(s);
    });
    return () => { closed = true; current?.close(); setSession(null); };
  }, [noteId, Boolean(note)]); // reopened only for another note, not when its title changes

  // Others' edits arriving live, after this tab's first sync, and edits made while offline.
  const synced = useRef(false);
  const offline = useRef({ was: false, edits: false });
  useEffect(() => {
    if (!session) return undefined;
    synced.current = false;
    const onUpdate = (update, origin) => {
      if (origin === 'remote') { if (synced.current) setLastChange({ by: 'other', at: new Date() }); return; }
      if (offline.current.was) offline.current.edits = true;
    };
    session.doc.on('update', onUpdate);
    return () => session.doc.off('update', onUpdate);
  }, [session]);

  // Saves this tab confirmed, and "Back online" once a reconnect has really caught up.
  const previous = useRef(live.status);
  useEffect(() => {
    const was = previous.current;
    previous.current = live.status;
    if (live.status === 'saved' && live.unsaved === 0) {
      if (synced.current && was === 'saving') setLastChange({ by: user.id, at: new Date() });
      synced.current = true;
    }
    if (live.status === 'offline') offline.current.was = true;
    if (offline.current.was && live.status === 'saved' && live.unsaved === 0) {
      toast({ text: offline.current.edits ? 'Back online. The changes you made while offline are saved.' : 'Back online. This note is up to date.' }, 5000);
      offline.current = { was: false, edits: false };
    }
  }, [live.status, live.unsaved, user.id]);

  // Escape leaves Focus mode, unless it is closing a dialog, a menu or the slash menu. The editor's
  // own keymap marks every Escape as handled, so from inside the editor that mark is not a reason.
  useEffect(() => {
    if (!focus) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape' || document.querySelector('[role=dialog], [data-testid=slash-menu]')) return;
      if (!e.defaultPrevented || e.target.closest?.('.ProseMirror')) setFocus(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focus]);

  const rename = async () => {
    const next = title.replace(/\s+/g, ' ').trim();
    if (!next || next === note.title) { setTitle(note.title); return; }
    try {
      const { note: renamed } = await notesApi.rename(noteId, { title: next, clientMutationId: newMutationId() });
      setData(() => ({ note: renamed }));
      setPagesVersion((v) => v + 1);
    } catch (err) {
      setTitle(note.title);
      toast({ err: true, text: `Couldn't rename the note. ${err.message}` });
    }
  };
  const remove = async () => {
    try {
      await notesApi.remove(noteId, newMutationId());
      toast({ text: `Deleted "${note.title}"` });
      navigate('/notes');
    } catch (err) {
      setDeleteError(err.message);
    }
  };
  const embed = (cardId) => {
    setPicking(false);
    // The card, then a paragraph to keep typing in (the cursor cannot rest on the card itself).
    keys.editor.current?.chain().focus().insertContent([{ type: 'cardEmbed', attrs: { cardId } }, { type: 'paragraph' }]).run();
  };

  const canEdit = live.canEdit && !['revoked', 'deleted'].includes(live.status);
  const [label, tone] = STATUS[live.status] ?? STATUS.connecting;
  const nameOf = (id) => (id === user.id ? 'you' : members.find((m) => m.id === id)?.name ?? 'a former member');
  // What the "last edited" line may say: a change this tab saw, or the server's record.
  const last = lastChange
    ? `Last change ${lastChange.by === 'other' ? 'from another editor' : 'by you'} · ${ago(lastChange.at, now)}`
    : note?.updatedBy ? `Last edited by ${nameOf(note.updatedBy)} · ${stamp(note.updatedAt)}` : note ? `Last edited ${stamp(note.updatedAt)}` : '';

  const topBar = note && (
    <div className="flex flex-wrap items-center gap-2 px-4 py-3 sm:px-5">
      {!focus && <Link to="/notes" className="text-[13px] font-semibold text-link">All notes</Link>}
      {!focus && <button type="button" onClick={() => setShowPages((v) => !v)} aria-expanded={showPages} className="flex h-9 items-center gap-1.5 rounded-full bg-sunken px-3 text-[13px] font-semibold lg:hidden"><PanelLeft size={15} aria-hidden="true" />Pages</button>}
      <Popover label="People in this note" width={280} trigger={(props) => (
        <button type="button" {...props} className="flex h-9 items-center gap-1.5 rounded-full bg-sunken px-3 text-[13px] font-semibold">
          <Users size={15} aria-hidden="true" />{people.length ? `${people.length} here` : 'Only you'}
          {people.slice(0, 4).map((p) => <span key={p.id} aria-hidden="true" className="size-2.5 rounded-full" style={{ background: p.color }} />)}
        </button>
      )}>
        <div className="flex flex-col gap-2 p-2">
          <SectionTitle>Here now</SectionTitle>
          {!people.length && <p className="text-[13px] text-muted">Only you.</p>}
          <ul aria-label="People in this note" className="flex flex-col gap-1.5">
            {people.map((p) => <li key={p.id} className="flex items-center gap-2 text-[14px]"><span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: p.color }} />{p.name}</li>)}
          </ul>
          {people.length > 0 && <p className="text-[12px] text-muted">Names are as each person's browser reports them; they aren't verified.</p>}
        </div>
      </Popover>
      <span className="flex-1" />
      <span role="status" aria-live="polite" data-note-status={live.status} className={cx('flex items-center gap-1.5 font-mono text-[11.5px]', tone)}>
        {live.status === 'saved' && <Check size={14} aria-hidden="true" />}
        {live.status === 'error' ? live.error : label}
      </span>
      <Button variant="surface" size="sm" aria-pressed={showHistory} onClick={() => setShowHistory((v) => !v)}><History size={15} aria-hidden="true" />{showHistory ? 'Hide history' : 'History'}</Button>
      {note.canDelete && !focus && <Button variant="ghost" size="sm" onClick={() => { setDeleteError(null); setDeleting(true); }}><Trash2 size={15} aria-hidden="true" />Delete</Button>}
      <Button size="sm" variant={focus ? 'surface' : 'primary'} aria-pressed={focus} onClick={() => setFocus((v) => !v)}>
        {focus ? <Minimize2 size={15} aria-hidden="true" /> : <Maximize2 size={15} aria-hidden="true" />}{focus ? 'Exit focus' : 'Focus'}
      </Button>
    </div>
  );

  const documentColumn = note && (
    <div className="mx-auto flex w-full max-w-[700px] flex-col gap-3 px-4 pt-4 pb-16 sm:px-6">
      <p data-testid="note-last-edited" className="w-fit rounded-full bg-sunken px-2.5 py-1 font-mono text-[11px] text-text2 uppercase">{last}</p>
      {canEdit ? (
        <input aria-label="Title" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} onBlur={rename}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { e.preventDefault(); setTitle(note.title); e.currentTarget.blur(); } }}
          className="display w-full bg-transparent text-[44px] leading-[.9] outline-none sm:text-[64px]" />
      ) : <h1 className="display text-[44px] leading-[.9] sm:text-[64px]">{note.title}</h1>}
      {!live.canEdit && live.status === 'saved' && <p className="text-[13px] text-muted">You can read this note. Only owners, admins and members can change it.</p>}
      {canEdit && <p className="text-[12.5px] text-muted">Type / for headings, lists, code, quotes and cards.</p>}
      {['revoked', 'deleted'].includes(live.status) ? <StateCard title={label} text="Go back to your notes." /> : session && <Editor session={session} live={live} me={user} keys={keys} />}
    </div>
  );

  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="Notes" viewOnly={role === 'viewer'} fixed>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<Skeleton className="h-96" />}>
        {note && (
          <CardEmbedContext.Provider value={embeds}>
            {focus ? (
              <div data-testid="note-focus" className="fixed inset-0 z-40 flex flex-col overflow-y-auto bg-surface">
                {topBar}
                {showHistory && <div className="mx-auto w-full max-w-[700px] px-4"><HistoryPanel noteId={noteId} canRestore={canEdit} onRestored={() => {}} /></div>}
                {documentColumn}
              </div>
            ) : (
              <div className="flex min-h-0 flex-1 gap-4 pt-2 pb-4 max-lg:flex-col">
                <PagesSidebar currentId={noteId} version={pagesVersion} onRenamed={(renamed) => { if (renamed.id === noteId) setData(() => ({ note: renamed })); }}
                  className={cx('w-[250px] shrink-0 max-lg:w-full', !showPages && 'max-lg:hidden')} />
                <section aria-label={note.title} className="flex min-w-0 flex-1 flex-col overflow-y-auto rounded-[28px] bg-surface">
                  {topBar}
                  {showHistory && <div className="mx-auto w-full max-w-[700px] px-4"><HistoryPanel noteId={noteId} canRestore={canEdit} onRestored={() => {}} /></div>}
                  {documentColumn}
                </section>
              </div>
            )}
          </CardEmbedContext.Provider>
        )}
      </ScreenState>
      {picking && <CardPicker cards={board.cards} status={board.status} onPick={embed} onClose={() => setPicking(false)} />}
      {deleting && (
        <Dialog title="Delete this note?" onClose={() => setDeleting(false)}>
          <div className="flex flex-col gap-4">
            <FormAlert>{deleteError}</FormAlert>
            <p className="text-text2">"{note.title}" and its history will be deleted for everyone. This can't be undone.</p>
            <div className="flex justify-end gap-2"><Button variant="ghost" onClick={() => setDeleting(false)}>Cancel</Button><Button variant="danger" onClick={remove}>Delete note</Button></div>
          </div>
        </Dialog>
      )}
    </Page>
  );
}
