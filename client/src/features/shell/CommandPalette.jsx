import { CheckSquare, FileText, Filter, Kanban, Keyboard, MessageSquare, Moon, Plus, Search, Sun, Table, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { searchApi } from '../../services/api/search.js';
import { createPortal } from 'react-dom';
import { useMatch, useNavigate } from 'react-router-dom';
import { cx, useFocusTrap } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { useAuthStore } from '../../stores/authStore.js';
import { NO_FILTERS, useBoardStore } from '../../stores/boardStore.js';
import { useUiStore } from '../../stores/uiStore.js';
import { ACCOUNT_NAV, ADMIN_NAV, BOARD_VIEW_NAV, NAV } from './nav.js';
import { newCardList } from './shortcuts.js';

export default function CommandPalette() {
  const { setPalette, setTheme, setShortcuts } = useUiStore();
  const { cards, board, lists, setFilters } = useBoardStore();
  const me = useAuthStore((s) => s.user?.id);
  const canEdit = useCan('card:edit');
  const isAdmin = useCan('members:view');
  const onBoard = Boolean(useMatch('/b/:boardId/*')) && board;
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const ref = useRef(null);
  const close = () => setPalette(false);
  useFocusTrap(ref, close);

  // Every board I may open (GET /api/search: cards, comments and notes), after typing pauses; the
  // open board's cards still match instantly below. A later answer replaces an earlier one; a
  // failure is shown with Try again, and the commands and the open board's cards stay usable.
  const EMPTY = { q: '', cards: [], comments: [], notes: [], busy: false, error: null };
  const [remote, setRemote] = useState(EMPTY);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) { setRemote(EMPTY); return undefined; }
    let current = true;
    setRemote((r) => ({ ...r, busy: true, error: null }));
    const timer = setTimeout(() => {
      searchApi.search({ q, type: 'all', limit: 5 }).then(
        (data) => { if (current) setRemote({ q, cards: data.cards?.items ?? [], comments: data.comments?.items ?? [], notes: data.notes?.items ?? [], busy: false, error: null }); },
        (error) => { if (current) setRemote({ ...EMPTY, q, error: error.message }); },
      );
    }, 250);
    return () => { current = false; clearTimeout(timer); };
  }, [query, attempt]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const view = (name) => () => navigate(`/b/${board.id}?view=${name}`);
    const first = newCardList(lists);
    const commands = [
      onBoard && canEdit && first && { icon: Plus, label: `Create card in ${first.name}`, run: () => navigate(`/b/${board.id}?view=board&add=${first.id}`) },
      onBoard && { icon: Kanban, label: 'Switch to Board view', run: view('board') },
      onBoard && { icon: Table, label: 'Switch to Table view', run: view('table') },
      onBoard && { icon: Filter, label: 'Show only my cards', run: () => setFilters({ ...NO_FILTERS, users: [me] }) },
      onBoard && { icon: X, label: 'Clear filters', run: () => setFilters(NO_FILTERS) },
      { icon: Moon, label: 'Change theme: Dark', run: () => setTheme('dark') },
      { icon: Sun, label: 'Change theme: Light', run: () => setTheme('light') },
      { icon: Keyboard, label: 'Keyboard shortcuts', hint: '?', run: () => setShortcuts(true) },
    ].filter((c) => c && (!q || c.label.toLowerCase().includes(q)));
    const go = [...NAV, ...BOARD_VIEW_NAV, ...(isAdmin ? ADMIN_NAV : []), ...ACCOUNT_NAV].map((n) => ({ icon: n.icon, label: n.label, hint: n.preview ? 'PREVIEW' : '', run: () => navigate(n.to) }))
      .filter((n) => !q || n.label.toLowerCase().includes(q));
    const hits = q ? Object.values(cards).filter((c) => `${c.id} ${c.title}`.toLowerCase().includes(q)).slice(0, 6)
      .map((c) => ({ icon: CheckSquare, label: c.title, hint: c.id, run: () => navigate(`/b/${c.boardId}/c/${c.id}`) })) : [];
    const shown = new Set(hits.map((h) => h.hint));
    const everywhere = q ? remote.cards.filter((c) => !shown.has(c.id)).map((c) => ({
      icon: CheckSquare, label: c.title, hint: `${c.id} · ${c.boardName}`, run: () => navigate(`/b/${c.boardId}/c/${c.id}`),
    })) : [];
    const said = q ? remote.comments.map((c) => ({
      icon: MessageSquare, label: c.snippet, hint: `${c.cardId} · ${c.boardName}`, run: () => navigate(`/b/${c.boardId}/c/${c.cardId}`),
    })) : [];
    const written = q ? remote.notes.map((n) => ({
      icon: FileText, label: n.title, detail: n.snippet, hint: n.boardName, run: () => navigate(`/notes/${n.id}`),
    })) : [];
    return [['Commands', commands], ['Cards', hits], ['All boards', everywhere], ['Comments', said], ['Notes', written], ['Go to', go]]
      .flatMap(([head, list]) => list.map((item, i) => ({ ...item, head: i ? null : head })));
  }, [query, cards, board, lists, onBoard, canEdit, isAdmin, me, navigate, setFilters, setTheme, setShortcuts, remote]);

  const active = Math.min(index, items.length - 1);
  const run = (item) => { close(); item.run(); };
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIndex(Math.min(active + 1, items.length - 1)); }
    if (e.key === 'ArrowUp') { e.preventDefault(); setIndex(Math.max(active - 1, 0)); }
    if (e.key === 'Enter' && items[active]) { e.preventDefault(); run(items[active]); }
  };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-scrim px-4 pt-[10vh]" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div ref={ref} role="dialog" aria-modal="true" aria-label="Command palette" className="w-full max-w-[620px] animate-in overflow-hidden rounded-pane bg-surface shadow-drag">
        <div className="flex h-16 items-center gap-3 px-5">
          <Search size={20} aria-hidden="true" />
          <input data-autofocus role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={items[active] && `palette-${active}`} aria-label="Type a command or search cards"
            value={query} onChange={(e) => { setQuery(e.target.value); setIndex(0); }} onKeyDown={onKeyDown} placeholder="Type a command or search cards" className="min-w-0 flex-1 bg-transparent text-lg outline-none" />
          <span className="rounded-lg bg-sunken px-2 font-mono text-[11px] leading-[26px] text-muted">ESC</span>
        </div>
        <div id="palette-list" role="listbox" aria-label="Results" className="flex max-h-[min(380px,60vh)] flex-col overflow-y-auto px-2.5 pb-2.5">
          {items.map((item, i) => (
            <div key={`${i}:${item.label}${item.hint}`} role="presentation">
              {item.head && <div className="eyebrow px-3 pt-3 pb-1.5 text-[10.5px]" role="presentation">{item.head}</div>}
              <div id={`palette-${i}`} role="option" aria-selected={i === active} onClick={() => run(item)} onMouseMove={() => setIndex(i)} ref={(el) => i === active && el?.scrollIntoView({ block: 'nearest' })}
                className={cx('flex h-[46px] cursor-pointer items-center gap-3 rounded-[14px] px-3 text-[14.5px] font-semibold', i === active && 'bg-primary-tint text-primary-ink')}>
                <item.icon size={17} aria-hidden="true" /><span className="flex-1 truncate">{item.label}{item.detail && <span className="ml-2 font-medium text-muted">{item.detail}</span>}</span><span className="font-mono text-[11.5px] text-muted">{item.hint}</span>
              </div>
            </div>
          ))}
        </div>
        {remote.busy && <p role="status" className="px-6 pb-3 text-center text-[13px] text-muted">Searching all boards…</p>}
        {remote.error && !remote.busy && (
          <p role="alert" className="flex items-center justify-center gap-2 px-6 pb-3 text-center text-[13px] text-danger-ink">
            Couldn't search all boards. {remote.error}
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="font-semibold underline">Try again</button>
          </p>
        )}
        {!items.length && !remote.busy && !remote.error && <p role="status" className="p-6 pt-0 text-center text-[13px] text-muted">Nothing matches "{query}".</p>}
        <div className="flex gap-4 bg-soft px-[22px] py-3 font-mono text-[11px] text-muted"><span>↑↓ NAVIGATE</span><span>↵ RUN</span></div>
      </div>
    </div>,
    document.body,
  );
}
