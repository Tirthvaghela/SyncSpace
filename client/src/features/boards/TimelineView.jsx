import { addDays, differenceInCalendarDays, eachDayOfInterval, format, parseISO } from 'date-fns';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Avatar, cx, PRIORITIES, Tabs } from '../../components/ui/index.jsx';
import { announce } from '../../lib/announce.js';
import { useCan } from '../../lib/can.js';
import { byPosition } from '../../lib/fractional.js';
import { longDate, todayISO } from '../../lib/dates.js';
import { NO_FILTERS, useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

// The board's Timeline page, laid out as the design reference (SyncSpace.html, "Timeline"): a
// TIMELINE heading with the zoom on the right, then one white panel, sized to its rows, with the
// card column fixed on the left and the date grid scrolling beside it. The cards are the ones the
// board already loaded (and its filters apply to), in date order, as bars from startDate to
// dueDate; cards with no dates come last, under Unscheduled. Dates are calendar dates
// ("2026-12-05"), parsed with parseISO and compared as strings, so nothing shifts between time
// zones. Dragging a bar moves both dates; dragging an edge changes one; a single date is a marker
// that moves. While dragging, a dashed outline shows the new dates. Every change goes through the
// board store's updateCard (optimistic, versioned, queued offline, rolled back with the server's
// message). Viewers can look and open cards.

const ISO = 'yyyy-MM-dd';
const ZOOMS = [{ id: 'day', label: 'Day' }, { id: 'week', label: 'Week' }, { id: 'month', label: 'Month' }];
const DAY_WIDTH = { day: 42, week: 16, month: 5 };
const ROW = 46; // a card row
const GROUP = 34; // the Unscheduled header row
const HEAD = 56; // the date header
const BAR_TOP = 8;
const BAR_HEIGHT = 30;
const PADDING_DAYS = { before: 2, after: 7 };

const PHONE = '(max-width: 639px)';
const onMediaChange = (notify) => {
  const query = window.matchMedia(PHONE);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const usePhone = () => useSyncExternalStore(onMediaChange, () => window.matchMedia(PHONE).matches);

const iso = (date) => format(date, ISO);
const shift = (day, n) => iso(addDays(parseISO(day), n));
const label = (day) => format(parseISO(day), 'MMM d').toUpperCase();
const minDate = (a, b) => (a < b ? a : b);
const maxDate = (a, b) => (a > b ? a : b);

// What a card looks like: from its list, not a separate status.
function stateOf(card, lists) {
  if (card.done) return 'done';
  const stage = lists.find((l) => l.id === card.listId)?.stage;
  return stage === 'progress' || stage === 'review' ? 'progress' : 'todo';
}
const lateBy = (card, today) => (card.dueDate && !card.done && card.dueDate < today ? differenceInCalendarDays(parseISO(today), parseISO(card.dueDate)) : 0);

function describe(card, state, late) {
  const when = card.startDate && card.dueDate ? `${longDate(card.startDate)} to ${longDate(card.dueDate)}`
    : card.dueDate ? `due ${longDate(card.dueDate)}` : card.startDate ? `starts ${longDate(card.startDate)}` : 'no dates';
  const status = { done: 'done', progress: 'in progress', todo: 'not started' }[state];
  return `${card.id}: ${card.title}. ${when}, ${status}${late ? `, ${late} ${late === 1 ? 'day' : 'days'} late` : ''}. ${PRIORITIES[card.priority].label} priority.`;
}

const BAR_STYLE = {
  done: 'bg-primary-tint text-primary-ink',
  progress: 'bg-solid text-on-primary', // the reference's purple, a shade darker so white text passes AA
  todo: 'bg-surface text-ink shadow-[inset_0_0_0_1.5px_var(--line-strong)]',
};

// The proposed dates while dragging: the bar moves, or one edge does (never past the other).
function proposed(card, mode, days) {
  if (mode === 'move') {
    return { startDate: card.startDate && shift(card.startDate, days), dueDate: card.dueDate && shift(card.dueDate, days) };
  }
  if (mode === 'start') return { startDate: minDate(shift(card.startDate, days), card.dueDate), dueDate: card.dueDate };
  return { startDate: card.startDate, dueDate: maxDate(shift(card.dueDate, days), card.startDate) };
}
const span = ({ startDate, dueDate }) => (startDate && dueDate ? `${label(startDate)}–${label(dueDate)}` : label(dueDate ?? startDate));
// The label beside the dashed outline: "DUE DEC 4 → DEC 6", as the reference.
function dragText(card, mode, days) {
  const next = proposed(card, mode, days);
  if (mode === 'start') return `START ${label(card.startDate)} → ${label(next.startDate)}`;
  if (mode === 'end') return `DUE ${label(card.dueDate)} → ${label(next.dueDate)}`;
  return `${card.id} · ${span(card)} → ${span(next)}`;
}

function Owner({ card, size }) {
  const owner = useWorkspaceStore((s) => s.members.find((m) => m.id === card.assigneeIds[0]));
  return owner ? <Avatar user={owner} size={size} className="shrink-0" /> : null;
}

// `toolbar`: the board's view tabs and filters (BoardPage.jsx), shown under the heading, where every
// other view has them under its own.
export default function TimelineView({ cards, lists, total, onOpen, toolbar = null }) {
  const canEdit = useCan('card:edit');
  const phone = usePhone();
  const board = useBoardStore((s) => s.board);
  const updateCard = useBoardStore((s) => s.updateCard);
  // The board's filters apply here too; say when they hide cards, since the chart can't show it.
  const filters = useBoardStore((s) => s.filters);
  const filtered = Boolean(filters.users.length || filters.priorities.length || filters.dueThisWeek);
  const [zoom, setZoom] = useState('day');
  const [drag, setShownDrag] = useState(null); // { id, mode, days }
  const dragRef = useRef(null); // the same, for the window listeners
  const setDrag = (next) => { dragRef.current = next; setShownDrag(next); };
  const scroller = useRef(null);
  const gesture = useRef(null);
  const ignoreClick = useRef(false);

  const today = todayISO();
  const W = DAY_WIDTH[zoom];
  const LEFT = phone ? 92 : 300;

  // The visible range: the board's dates, every card date and today, with room after. As the
  // reference, it starts on the first of them, unless that is today (then a couple of days before).
  const range = useMemo(() => {
    const dates = [board?.startDate, board?.endDate, today, ...cards.flatMap((c) => [c.startDate, c.dueDate])].filter(Boolean);
    const first = dates.reduce(minDate);
    const last = dates.reduce(maxDate);
    return { start: shift(first, first === today ? -PADDING_DAYS.before : 0), end: shift(last, PADDING_DAYS.after) };
  }, [board?.startDate, board?.endDate, cards, today]);
  const days = useMemo(() => eachDayOfInterval({ start: parseISO(range.start), end: parseISO(range.end) }).map(iso), [range]);
  const x = (day) => differenceInCalendarDays(parseISO(day), parseISO(range.start)) * W;
  const width = days.length * W;

  // Rows: every dated card in the open lists, by start (or the one date), then due date; then the
  // cards with no dates. A bar's colour says where its list is (done, in progress, not started).
  const rows = useMemo(() => {
    const out = [];
    const open = new Set(lists.map((l) => l.id));
    const shown = cards.filter((c) => open.has(c.listId));
    const dated = (c) => c.startDate || c.dueDate;
    const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const order = (a, b) => compare(a.startDate ?? a.dueDate, b.startDate ?? b.dueDate) || compare(a.dueDate ?? '', b.dueDate ?? '') || byPosition(a, b);
    shown.filter(dated).sort(order).forEach((card) => out.push({ kind: 'card', key: card.id, card }));
    const undated = shown.filter((c) => !dated(c)).sort(byPosition);
    if (undated.length) {
      out.push({ kind: 'group', key: 'g-unscheduled', title: 'Unscheduled', count: undated.length, unscheduled: true });
      undated.forEach((card) => out.push({ kind: 'card', key: card.id, card, unscheduled: true }));
    }
    let y = 0;
    return out.map((row) => { const at = { ...row, y }; y += row.kind === 'group' ? GROUP : ROW; return at; });
  }, [cards, lists]);
  const height = rows.reduce((sum, r) => sum + (r.kind === 'group' ? GROUP : ROW), 0);
  const rowOf = useMemo(() => new Map(rows.filter((r) => r.kind === 'card' && !r.unscheduled).map((r) => [r.card.id, r])), [rows]);

  // Where a card's bar or marker is drawn. While it is dragged it stays put, and its dashed
  // outline is drawn at the proposed dates (`ghost`), as the reference.
  const shape = (dates) => {
    if (dates.startDate && dates.dueDate) return { kind: 'bar', left: x(dates.startDate) + 2, right: x(dates.dueDate) + W - 2, dates };
    const day = dates.dueDate ?? dates.startDate;
    const size = Math.max(W - 4, 16);
    return { kind: 'marker', left: x(day) + W / 2 - size / 2, right: x(day) + W / 2 + size / 2, dates };
  };
  const ghostOf = (card) => (drag?.id === card.id && drag.days ? { ...shape(proposed(card, drag.mode, drag.days)), text: dragText(card, drag.mode, drag.days) } : null);

  // Dependencies between visible cards: from the end of what is depended on to the start of the card.
  const links = rows.filter((r) => r.kind === 'card' && !r.unscheduled).flatMap(({ card, y }) => card.dependencyIds
    .filter((id) => rowOf.has(id))
    .map((id) => {
      const from = rowOf.get(id);
      const a = shape(from.card);
      const b = shape(card);
      const y1 = from.y + BAR_TOP + BAR_HEIGHT / 2;
      const y2 = y + BAR_TOP + BAR_HEIGHT / 2;
      const mid = Math.max(a.right + 8, Math.min(b.left - 8, a.right + 14));
      return { key: `${id}>${card.id}`, from: id, to: card.id, d: `M${a.right} ${y1} H${mid} V${y2} H${b.left - 2}` };
    }));

  // Open where the work starts, as the reference: the earlier of the board's first day and the
  // first card's, flush with the card column; with neither (or both long before today), a couple of
  // days before today. Again whenever the zoom or the range changes.
  const firstCard = rows[0]?.kind === 'card' ? rows[0].card.startDate ?? rows[0].card.dueDate : null;
  const firstDay = [board?.startDate, firstCard].filter(Boolean).reduce(minDate, today);
  const leadIn = differenceInCalendarDays(parseISO(today), parseISO(firstDay)) <= 21 && firstDay !== today ? 0 : 2;
  const focusDay = leadIn ? today : firstDay;
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollLeft = Math.max(0, (differenceInCalendarDays(parseISO(focusDay), parseISO(range.start)) - leadIn) * W);
  }, [zoom, range.start, focusDay, leadIn, W]);

  // A drag: from pointer-down, follow the pointer; Escape cancels, release saves. The listeners
  // are added at pointer-down itself, so a quick gesture is never missed before a re-render.
  const live = useRef({});
  live.current = { cards, W, updateCard };
  const stopRef = useRef(null);
  useEffect(() => () => stopRef.current?.(), []); // leaving mid-drag

  function listen() {
    const move = (e) => {
      const g = gesture.current;
      const d = dragRef.current;
      if (!g || !d) return;
      const dx = e.clientX - g.x;
      if (!g.moved && Math.abs(dx) < 4) return;
      g.moved = true;
      const daysMoved = Math.round(dx / live.current.W);
      if (d.days !== daysMoved) setDrag({ ...d, days: daysMoved });
    };
    const finish = () => {
      stopRef.current?.();
      gesture.current = null;
      useBoardStore.setState({ dragging: false });
      setDrag(null);
    };
    const end = () => {
      const g = gesture.current;
      const d = dragRef.current;
      finish();
      if (!d || !g?.moved) return;
      // The click that ends the drag is not "open".
      ignoreClick.current = true;
      setTimeout(() => { ignoreClick.current = false; }, 0);
      const card = live.current.cards.find((c) => c.id === d.id);
      if (!card || !d.days) return;
      const next = proposed(card, d.mode, d.days);
      const changes = Object.fromEntries(['startDate', 'dueDate'].filter((k) => next[k] !== card[k]).map((k) => [k, next[k]]));
      if (!Object.keys(changes).length) return;
      live.current.updateCard(card.id, changes);
      announce(`${card.id} now ${span(next)}.`);
    };
    const cancel = (e) => {
      if (e.key !== 'Escape') return;
      finish();
      announce('Cancelled. The dates are unchanged.');
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
    window.addEventListener('pointercancel', end);
    window.addEventListener('keydown', cancel);
    stopRef.current = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
      window.removeEventListener('keydown', cancel);
      stopRef.current = null;
    };
  }

  const begin = (card, mode) => (e) => {
    if (!canEdit || e.button !== 0) return;
    e.stopPropagation();
    stopRef.current?.();
    gesture.current = { x: e.clientX, moved: false };
    useBoardStore.setState({ dragging: true });
    setDrag({ id: card.id, mode, days: 0 });
    listen();
  };
  const open = (id) => { if (!ignoreClick.current) onOpen(id); };

  // Month labels: each month's first day, and the first, partial month's when there is room for
  // its label before the next one ("NOV" at Day zoom, "NOV 2026" otherwise).
  const nextFirst = days.findIndex((d, i) => i > 0 && d.endsWith('-01'));
  const roomForFirst = nextFirst < 0 || nextFirst * W >= (zoom === 'day' ? 36 : 72);
  const months = days.filter((d, i) => d.endsWith('-01') || (i === 0 && roomForFirst));
  const weekends = zoom === 'month' ? [] : days.filter((d) => [0, 6].includes(parseISO(d).getDay()));
  const clearFilters = () => useBoardStore.getState().setFilters(NO_FILTERS);

  return (
    <div data-testid="timeline" className="absolute inset-0 flex flex-col gap-4">
      {/* The heading, as the reference: TIMELINE on the left; the drag hint and the zoom on the right */}
      <div className="flex flex-wrap items-end gap-3 px-2 pt-2">
        <h1 className="display mr-auto text-[clamp(52px,6vw,80px)]">Timeline</h1>
        {filtered && (
          <button type="button" onClick={clearFilters} className="mb-1 h-9 rounded-full bg-surface px-3.5 text-[13px] font-semibold text-link">
            Filtered · {cards.length} of {total} shown · Clear
          </button>
        )}
        {canEdit && !phone && <span className="pb-3 text-[13px] text-muted max-md:hidden">Drag a bar to move it, drag an edge to change dates</span>}
        <Tabs label="Timeline zoom" tabs={ZOOMS} value={zoom} onChange={setZoom} />
      </div>
      {toolbar}

      {/* One white panel, as tall as its rows (scrolling inside when they don't fit) */}
      <div ref={scroller} data-testid="timeline-scroller" className="relative min-h-0 shrink overflow-auto rounded-[28px] bg-surface py-2">
        <div className="relative" style={{ width: LEFT + width, minHeight: HEAD + height }}>
          {/* Date header */}
          <div className="sticky top-0 z-20 flex bg-surface" style={{ height: HEAD }}>
            <div className="sticky left-0 z-10 flex shrink-0 items-center bg-surface px-5 font-mono text-[10.5px] tracking-[.06em] text-muted max-sm:px-3" style={{ width: LEFT }}>CARD</div>
            <div className="relative shrink-0" style={{ width }} aria-hidden="true">
              {months.map((d) => <span key={`m${d}`} className="absolute top-1 font-mono text-[10.5px] text-muted" style={{ left: x(d) + 8 }}>{format(parseISO(d), zoom === 'day' ? 'MMM' : 'MMM yyyy').toUpperCase()}</span>)}
              {zoom === 'day' && days.map((d) => {
                const wd = parseISO(d).getDay();
                return (
                  <span key={d} className="absolute top-5 flex flex-col items-center gap-px" style={{ left: x(d), width: W }}>
                    <span className="font-mono text-[9.5px] text-[color:var(--faint)]">{'SMTWTFS'[wd]}</span>
                    <span data-day={d} className={cx('h-[22px] min-w-[26px] rounded-full text-center font-mono text-[11px] leading-[22px] font-semibold', d === today ? 'bg-solid text-on-primary' : [0, 6].includes(wd) ? 'text-[color:var(--faint)]' : 'text-text2')}>{format(parseISO(d), 'd')}</span>
                  </span>
                );
              })}
              {zoom === 'week' && days.filter((d) => parseISO(d).getDay() === 1).map((d) => (
                <span key={d} className="absolute top-6 border-l border-line pl-1 font-mono text-[11px] font-semibold text-text2" style={{ left: x(d) }}>{format(parseISO(d), 'MMM d')}</span>
              ))}
              {zoom !== 'day' && <span className="absolute bottom-1 h-[18px] rounded-full bg-solid px-1.5 font-mono text-[10px] leading-[18px] text-on-primary" style={{ left: x(today) + W / 2 - 4 }}>TODAY</span>}
            </div>
          </div>

          {/* Weekends, dependency lines and the today line, behind the rows */}
          <div aria-hidden="true" className="pointer-events-none absolute" style={{ left: LEFT, top: HEAD, width, height }}>
            {weekends.map((d) => <span key={`w${d}`} className="absolute inset-y-0 bg-soft" style={{ left: x(d), width: W }} />)}
            {zoom === 'month' && months.map((d) => <span key={`l${d}`} className="absolute inset-y-0 w-px bg-line" style={{ left: x(d) }} />)}
            <svg width={width} height={height} className="absolute inset-0 overflow-visible" data-testid="timeline-links">
              <defs><marker id="timeline-arrow" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0 L8 4 L0 8 z" fill="var(--faint)" /></marker></defs>
              {links.map((l) => <path key={l.key} data-testid="timeline-link" data-from={l.from} data-to={l.to} d={l.d} fill="none" stroke="var(--faint)" strokeWidth="1.5" strokeLinejoin="round" markerEnd="url(#timeline-arrow)" />)}
            </svg>
            <span data-testid="timeline-today" className="absolute -top-2 bottom-0 w-0.5 bg-primary" style={{ left: x(today) + W / 2 - 1 }} />
          </div>

          {/* Rows */}
          <div className="relative" style={{ height }}>
            {rows.map((row) => (row.kind === 'group' ? (
              <div key={row.key} data-testid="timeline-group" data-unscheduled={row.unscheduled || undefined} className="absolute flex items-end" style={{ top: row.y, height: GROUP, width: LEFT + width }}>
                <h2 className="eyebrow sticky left-0 flex items-center gap-2 bg-surface px-5 pb-1 max-sm:px-3" style={{ width: LEFT }}>{row.title}<span>{row.count}</span></h2>
              </div>
            ) : (
              <TimelineRow key={row.key} row={row} lists={lists} left={LEFT} width={width} phone={phone}
                shape={row.unscheduled ? null : shape(row.card)} ghost={row.unscheduled ? null : ghostOf(row.card)}
                late={lateBy(row.card, today)} lateX={row.card.dueDate ? x(row.card.dueDate) + W : 0} W={W}
                canEdit={canEdit} begin={begin} open={open} />
            )))}
          </div>
          {!rows.length && (
            <p className="sticky left-0 p-6 text-muted" style={{ width: `min(100%, ${LEFT + 400}px)` }}>
              {filtered ? 'No cards match the filters. ' : 'No cards to show. Cards appear here once they have a start or due date.'}
              {filtered && <button type="button" onClick={clearFilters} className="font-semibold text-link">Clear filters</button>}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

function TimelineRow({ row, lists, left, width, phone, shape, ghost, late, lateX, W, canEdit, begin, open }) {
  const { card } = row;
  const state = stateOf(card, lists);
  const text = describe(card, state, late);
  return (
    <div data-testid="timeline-row" data-card-id={card.id} className="absolute flex" style={{ top: row.y, height: ROW, width: left + width }}>
      <button type="button" onClick={() => open(card.id)} aria-label={text} title={card.title}
        className="sticky left-0 z-10 flex shrink-0 items-center gap-2 bg-surface px-5 text-left hover:bg-soft max-sm:px-3" style={{ width: left }}>
        <span className="w-[60px] shrink-0 font-mono text-[11px] text-muted">{card.id}</span>
        {!phone && <span className="min-w-0 flex-1 truncate text-[13.5px] font-bold text-ink">{card.title}</span>}
        {!phone && <Owner card={card} size={24} />}
      </button>
      <div className="relative shrink-0" style={{ width }}>
        {row.unscheduled && <span className="sticky left-[calc(var(--left)+20px)] flex h-full items-center pl-5 text-[13px] text-muted" style={{ '--left': `${left}px` }}>No start or due date</span>}
        {shape && late > 0 && (
          <span data-testid="timeline-late" className="absolute flex items-center rounded-r-full pl-3 font-mono text-[11px] font-semibold whitespace-nowrap text-[color:var(--pri-urgent-fg)]"
            style={{ left: lateX - 6, width: Math.max(late * W + 4, 44), top: BAR_TOP, height: BAR_HEIGHT, background: 'repeating-linear-gradient(135deg, var(--pri-urgent-bg) 0 5px, color-mix(in srgb, var(--pri-urgent-bg) 35%, var(--surface)) 5px 10px)' }}>
            {late}D LATE
          </span>
        )}
        {shape && (
          <button type="button" data-testid="timeline-bar" data-card-id={card.id} data-kind={shape.kind} data-state={state} aria-label={text}
            onClick={() => open(card.id)} onPointerDown={begin(card, 'move')}
            className={cx('absolute flex items-center gap-1 overflow-hidden rounded-full font-mono text-[11px] font-semibold whitespace-nowrap', BAR_STYLE[state],
              shape.kind === 'bar' ? 'px-1' : 'justify-center', canEdit && 'cursor-grab touch-none active:cursor-grabbing')}
            style={{ left: shape.left, width: Math.max(shape.right - shape.left, 12), top: BAR_TOP, height: BAR_HEIGHT }}>
            {shape.kind === 'bar' && <Owner card={card} size={22} />}
            {shape.kind === 'bar' && shape.right - shape.left > 70 && <span className="overflow-hidden">{card.id}</span>}
            {shape.kind === 'marker' && <span aria-hidden="true" className="size-2 rotate-45 bg-current" />}
            {canEdit && shape.kind === 'bar' && <>
              <span data-edge="start" aria-hidden="true" onPointerDown={begin(card, 'start')} className="absolute inset-y-0 left-0 w-2 cursor-ew-resize" />
              <span data-edge="end" aria-hidden="true" onPointerDown={begin(card, 'end')} className="absolute inset-y-0 right-0 w-2 cursor-ew-resize" />
            </>}
          </button>
        )}
        {ghost && <>
          <span data-testid="timeline-ghost" aria-hidden="true" className="pointer-events-none absolute rounded-full border-2 border-dashed border-primary"
            style={{ left: ghost.left, width: Math.max(ghost.right - ghost.left, 12), top: BAR_TOP, height: BAR_HEIGHT }} />
          <span data-testid="timeline-drag-label" aria-hidden="true" className="pointer-events-none absolute z-[15] rounded-full bg-panel px-2.5 py-1 font-mono text-[11px] whitespace-nowrap text-on-panel"
            style={ghost.right > 240 ? { left: ghost.right, top: BAR_TOP + 34, transform: 'translateX(-100%)' } : { left: ghost.left, top: BAR_TOP + 34 }}>
            {ghost.text}
          </span>
        </>}
      </div>
    </div>
  );
}
