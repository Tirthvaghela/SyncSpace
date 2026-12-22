import { DndContext, DragOverlay, KeyboardSensor, MouseSensor, pointerWithin, TouchSensor, useDraggable, useSensor, useSensors } from '@dnd-kit/core';
import { addDays, addMonths, addWeeks, eachDayOfInterval, endOfMonth, endOfWeek, format, parseISO, startOfMonth, startOfWeek } from 'date-fns';
import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Avatar, Button, cx, IconButton, Popover, PRIORITIES, PRIORITY_ORDER, Tabs } from '../../components/ui/index.jsx';
import { announce } from '../../lib/announce.js';
import { useCan } from '../../lib/can.js';
import { isOverdue, longDate, todayISO } from '../../lib/dates.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

// The board's Calendar view: the cards the board already loaded (and the filters already apply
// to), placed on their due dates. Due dates are calendar dates ("2026-12-05"), compared and
// formatted as strings and parsed with parseISO, so a card stays on its day in every time zone.
// Rescheduling goes through the board store's updateCard: optimistic, versioned, queued offline
// and rolled back with a message when the server refuses it. Viewers can look and open cards.

const ISO = 'yyyy-MM-dd';
const WEEK = { weekStartsOn: 1 }; // as weekEndISO in lib/dates.js
const IN_CELL = 3; // cards shown in a month cell before "+N more"
const MODES = [{ id: 'month', label: 'Month' }, { id: 'week', label: 'Week' }];
const KEYS = { start: ['Space'], cancel: ['Escape'], end: ['Space'] };
const SILENT = { onDragStart() {}, onDragMove() {}, onDragOver() {}, onDragEnd() {}, onDragCancel() {} };
const INSTRUCTIONS = { draggable: 'Press Space to pick up a card. Use the arrow keys to choose a day, Space to drop it, or Escape to cancel.' };
const STEPS = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 7, ArrowUp: -7 };

const PHONE = '(max-width: 639px)';
const onMediaChange = (notify) => {
  const query = window.matchMedia(PHONE);
  query.addEventListener('change', notify);
  return () => query.removeEventListener('change', notify);
};
const usePhone = () => useSyncExternalStore(onMediaChange, () => window.matchMedia(PHONE).matches);

const dayLabel = (iso) => format(parseISO(iso), 'MMM d').toUpperCase();
const rank = (card) => PRIORITY_ORDER.indexOf(card.priority);
const byPriority = (a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id);

function describe(card) {
  const due = card.dueDate ? `${isOverdue(card) ? 'overdue, was due' : 'due'} ${longDate(card.dueDate)}` : 'no due date';
  return `${card.id}: ${card.title}. ${PRIORITIES[card.priority].label} priority, ${due}${card.done ? ', done' : ''}.`;
}

function ChipBody({ card }) {
  const { icon: Icon } = PRIORITIES[card.priority];
  const owner = useWorkspaceStore((s) => s.members.find((m) => m.id === card.assigneeIds[0]));
  return (
    <>
      <Icon size={11} strokeWidth={2.6} aria-hidden="true" className="shrink-0" />
      <span className={cx('min-w-0 flex-1 truncate text-left', card.done && 'line-through')}>{card.title}</span>
      {owner && <Avatar user={owner} size={16} className="shrink-0" />}
    </>
  );
}

const chipClass = (card) => cx(
  'flex h-7 w-full min-w-0 items-center gap-1.5 rounded-full px-2 text-[11.5px] font-bold sm:h-6',
  card.done && 'opacity-70',
  isOverdue(card) && 'shadow-[inset_0_0_0_1.5px_var(--pri-urgent-fg)]',
);
const chipStyle = (card) => ({ background: PRIORITIES[card.priority].bg, color: PRIORITIES[card.priority].fg });

// A card on the calendar: opens the card, and an editor can drag it to another day.
function Chip({ card, onOpen, draggable, ignoreClick }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: card.id, disabled: !draggable });
  return (
    <button ref={setNodeRef} type="button" data-testid="calendar-card" data-card-id={card.id} aria-label={describe(card)}
      {...(draggable ? { ...attributes, ...listeners } : {})}
      onClick={() => { if (!ignoreClick.current) onOpen(card.id); }}
      className={cx(chipClass(card), draggable && 'touch-none', isDragging && 'border-[1.5px] border-dashed border-strong !bg-transparent text-transparent !shadow-none')}
      style={isDragging ? undefined : chipStyle(card)}>
      <ChipBody card={card} />
    </button>
  );
}

// The same card in a list that is not draggable: "+N more" and the phone agenda.
function PlainChip({ card, onOpen }) {
  return (
    <button type="button" data-testid="calendar-card" data-card-id={card.id} aria-label={describe(card)} onClick={() => onOpen(card.id)} className={chipClass(card)} style={chipStyle(card)}>
      <ChipBody card={card} />
    </button>
  );
}

function Day({ iso, muted, today, cards, limit, target, dragging, onOpen, draggable, ignoreClick }) {
  const shown = limit ? cards.slice(0, limit) : cards;
  const hidden = cards.length - shown.length;
  const landing = target && !cards.some((c) => c.id === dragging);
  return (
    <div data-day={iso} data-testid="calendar-day" aria-label={longDate(iso)} role="group"
      className={cx('flex min-w-0 flex-col gap-1 rounded-[18px] p-2 transition-colors', limit ? 'min-h-[96px] lg:min-h-[118px]' : 'min-h-[280px]', target ? 'bg-primary-tint' : 'bg-surface')}>
      <span className={cx('flex h-[26px] min-w-[26px] items-center justify-center self-start rounded-full px-1.5 font-mono text-xs font-semibold', today ? 'bg-solid text-on-primary' : muted ? 'text-muted' : 'text-ink')}
        {...(today && { 'aria-current': 'date' })}>
        {format(parseISO(iso), 'd')}
      </span>
      {shown.map((card) => <Chip key={card.id} card={card} onOpen={onOpen} draggable={draggable} ignoreClick={ignoreClick} />)}
      {landing && <div aria-hidden="true" data-testid="calendar-drop-preview" className="h-6 shrink-0 rounded-full border-[1.5px] border-dashed border-primary" />}
      {hidden > 0 && (
        <Popover width={280} label={`Cards due ${longDate(iso)}`}
          trigger={(props) => <button type="button" {...props} className="self-start rounded-full px-2 text-left text-[12px] font-semibold text-link hover:bg-sunken">+{hidden} more</button>}>
          {(close) => (
            <div className="flex flex-col gap-1.5 p-1">
              <span className="eyebrow px-1 pb-1">{longDate(iso)}</span>
              {cards.map((card) => <PlainChip key={card.id} card={card} onOpen={(id) => { close(); onOpen(id); }} />)}
            </div>
          )}
        </Popover>
      )}
    </div>
  );
}

function NoDueDate({ cards, onOpen, draggable, ignoreClick }) {
  const [open, setOpen] = useState(false);
  if (!cards.length) return null;
  return (
    <section aria-label="Cards with no due date" className="rounded-[18px] bg-surface p-3">
      <button type="button" aria-expanded={open} aria-controls="calendar-no-date" onClick={() => setOpen(!open)} className="flex min-h-11 w-full items-center gap-2 rounded-xl px-1 text-left font-semibold sm:min-h-9">
        <ChevronDown size={16} aria-hidden="true" className={cx('transition-transform', !open && '-rotate-90')} />No due date ({cards.length})
      </button>
      {open && (
        <div id="calendar-no-date" className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-[repeat(auto-fill,minmax(220px,1fr))]">
          {cards.map((card) => (draggable ? <Chip key={card.id} card={card} onOpen={onOpen} draggable ignoreClick={ignoreClick} /> : <PlainChip key={card.id} card={card} onOpen={onOpen} />))}
        </div>
      )}
    </section>
  );
}

function Agenda({ days, byDay, onOpen }) {
  const filled = days.filter((iso) => byDay.get(iso)?.length);
  if (!filled.length) return <p className="rounded-[18px] bg-surface p-4 text-center text-muted">No cards are due in this period.</p>;
  return (
    <ol aria-label="Cards by due date" className="flex flex-col gap-2">
      {filled.map((iso) => (
        <li key={iso} data-day={iso} data-testid="calendar-agenda-day" className="flex flex-col gap-1.5 rounded-[18px] bg-surface p-3">
          <h3 className={cx('font-mono text-xs font-semibold', iso === todayISO() ? 'text-link' : 'text-text2')}>{format(parseISO(iso), 'EEE, MMM d').toUpperCase()}{iso === todayISO() ? ' · TODAY' : ''}</h3>
          {byDay.get(iso).map((card) => <PlainChip key={card.id} card={card} onOpen={onOpen} />)}
        </li>
      ))}
    </ol>
  );
}

export default function CalendarView({ cards, onOpen }) {
  const canEdit = useCan('card:edit');
  const phone = usePhone();
  const { updateCard } = useBoardStore();
  const [mode, setMode] = useState('month');
  const [anchor, setAnchor] = useState(todayISO); // any day inside the period on screen
  const [activeId, setActiveId] = useState(null);
  const [target, setShownTarget] = useState(null); // the day under the dragged card
  const targetRef = useRef(null); // the same, for callbacks dnd-kit kept from the drag's start
  const setTarget = (day) => { targetRef.current = day; setShownTarget(day); };
  const pointer = useRef(null);
  const keyboard = useRef(null); // the day chosen with the arrow keys
  const ignoreClick = useRef(false);

  const today = todayISO();
  const at = parseISO(anchor);
  const days = useMemo(() => {
    const day = parseISO(anchor);
    const range = mode === 'month'
      ? { start: startOfWeek(startOfMonth(day), WEEK), end: endOfWeek(endOfMonth(day), WEEK) }
      : { start: startOfWeek(day, WEEK), end: endOfWeek(day, WEEK) };
    return eachDayOfInterval(range).map((d) => format(d, ISO));
  }, [anchor, mode]);
  const month = format(at, 'yyyy-MM');
  const { byDay, undated } = useMemo(() => {
    const map = new Map();
    const none = [];
    cards.forEach((card) => {
      if (!card.dueDate) none.push(card);
      else map.set(card.dueDate, [...(map.get(card.dueDate) ?? []), card]);
    });
    map.forEach((list) => list.sort(byPriority));
    return { byDay: map, undated: none.sort(byPriority) };
  }, [cards]);
  // dnd-kit keeps callbacks from when a drag began; this always has current data.
  const live = useRef({});
  live.current = { cards, days };

  useEffect(() => {
    if (!activeId) return undefined;
    const track = (e) => {
      const p = e.touches?.[0] ?? e;
      pointer.current = { x: p.clientX, y: p.clientY };
      const day = document.elementsFromPoint(p.clientX, p.clientY).map((el) => el.closest('[data-day]')).find(Boolean)?.dataset.day ?? null;
      setTarget(day);
    };
    window.addEventListener('mousemove', track, true);
    window.addEventListener('touchmove', track, true);
    return () => { window.removeEventListener('mousemove', track, true); window.removeEventListener('touchmove', track, true); };
  }, [activeId]);

  const draggable = canEdit && !phone;
  const step = (n) => setAnchor(format(mode === 'month' ? addMonths(at, n) : addWeeks(at, n), ISO));

  function coordinateGetter(event, { currentCoordinates }) {
    const move = STEPS[event.code];
    if (!move || !keyboard.current) return undefined;
    event.preventDefault();
    const next = format(addDays(parseISO(keyboard.current), move), ISO);
    const cell = document.querySelector(`[data-day="${next}"]`);
    if (!cell) return currentCoordinates; // off the period on screen
    keyboard.current = next;
    setTarget(next);
    announce(longDate(next));
    const rect = cell.getBoundingClientRect();
    return { x: rect.left + 12, y: rect.top + 30 };
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter, keyboardCodes: KEYS }),
  );

  function onDragStart({ active, activatorEvent }) {
    const card = live.current.cards.find((c) => c.id === active.id);
    setActiveId(active.id);
    useBoardStore.setState({ dragging: true });
    pointer.current = null;
    const usingKeys = activatorEvent instanceof KeyboardEvent;
    const start = card?.dueDate && live.current.days.includes(card.dueDate) ? card.dueDate : live.current.days.find((d) => d === today) ?? live.current.days[0];
    keyboard.current = usingKeys ? start : null;
    setTarget(usingKeys ? start : null);
    if (usingKeys) announce(`Picked up ${card.id}, ${card.title}. Use the arrow keys to choose a day, Space to drop, Escape to cancel.`);
  }
  function finish() {
    setActiveId(null);
    setTarget(null);
    keyboard.current = null;
    useBoardStore.setState({ dragging: false });
    // The mouse button comes up over a card: that click is the end of the drag, not "open".
    ignoreClick.current = true;
    setTimeout(() => { ignoreClick.current = false; }, 0);
  }
  function onDragEnd({ active }) {
    const day = keyboard.current ?? targetRef.current;
    const card = live.current.cards.find((c) => c.id === active.id);
    finish();
    if (!card || !day || day === card.dueDate) {
      if (card) announce(`${card.id} not moved.`);
      return;
    }
    updateCard(card.id, { dueDate: day });
    announce(`${card.id} now due ${longDate(day)}.`);
  }
  function onDragCancel({ active }) {
    finish();
    announce(`Cancelled. ${active.id} keeps its due date.`);
  }

  const activeCard = activeId && cards.find((c) => c.id === activeId);
  const heading = (
    <div className="flex flex-wrap items-end gap-3">
      <h2 className="display min-w-0 text-[44px] sm:text-[64px] lg:text-[80px]" aria-live="polite">
        {format(at, 'MMMM')} <span className="text-link">{format(at, 'yyyy')}</span>
      </h2>
      {mode === 'week' && <span className="pb-1 font-mono text-xs text-text2">{dayLabel(days[0])} – {dayLabel(days.at(-1))}</span>}
      <span className="flex-1" />
      <div className="flex flex-wrap items-center gap-2">
        <IconButton label={mode === 'month' ? 'Previous month' : 'Previous week'} onClick={() => step(-1)} className="size-11 bg-surface"><ChevronLeft size={17} /></IconButton>
        <IconButton label={mode === 'month' ? 'Next month' : 'Next week'} onClick={() => step(1)} className="size-11 bg-surface"><ChevronRight size={17} /></IconButton>
        <Button variant="surface" onClick={() => setAnchor(today)} disabled={mode === 'month' ? month === today.slice(0, 7) : days.includes(today)}>Today</Button>
        <Tabs label="Calendar range" tabs={MODES} value={mode} onChange={setMode} />
      </div>
    </div>
  );

  return (
    <div data-testid="calendar" className="absolute inset-0 flex flex-col gap-4 overflow-y-auto overflow-x-hidden pb-4">
      {heading}
      {phone ? (
        <Agenda days={days.filter((d) => mode === 'week' || d.startsWith(month))} byDay={byDay} onOpen={onOpen} />
      ) : (
        <DndContext sensors={sensors} collisionDetection={pointerWithin} accessibility={{ announcements: SILENT, screenReaderInstructions: INSTRUCTIONS }}
          onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
          <div className="grid grid-cols-[repeat(7,minmax(0,1fr))] gap-2" data-testid={`calendar-${mode}`}>
            {days.slice(0, 7).map((iso) => <span key={`h${iso}`} aria-hidden="true" className="px-2.5 font-mono text-[11px] tracking-[.06em] text-text2">{format(parseISO(iso), 'EEE').toUpperCase()}</span>)}
            {days.map((iso) => (
              <Day key={iso} iso={iso} muted={mode === 'month' && !iso.startsWith(month)} today={iso === today} cards={byDay.get(iso) ?? []}
                limit={mode === 'month' ? IN_CELL : 0} target={activeId && target === iso} dragging={activeId} onOpen={onOpen} draggable={draggable} ignoreClick={ignoreClick} />
            ))}
          </div>
          <NoDueDate cards={undated} onOpen={onOpen} draggable={draggable} ignoreClick={ignoreClick} />
          <DragOverlay dropAnimation={null} className="pointer-events-none">
            {activeCard && (
              <div aria-hidden="true" className="flex w-[220px] flex-col items-start gap-1.5">
                <div className={cx(chipClass(activeCard), 'rotate-[1.5deg] shadow-drag')} style={chipStyle(activeCard)}><ChipBody card={activeCard} /></div>
                <span data-testid="calendar-drag-label" className="flex items-center gap-1.5 rounded-full bg-panel px-2.5 py-1 font-mono text-[11px] font-semibold text-on-panel">
                  {activeCard.dueDate ? `DUE ${dayLabel(activeCard.dueDate)}` : 'NO DATE'}<ArrowRight size={11} />{target ? dayLabel(target) : '…'}
                </span>
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}
      {phone && <NoDueDate cards={undated} onOpen={onOpen} draggable={false} ignoreClick={ignoreClick} />}
    </div>
  );
}
