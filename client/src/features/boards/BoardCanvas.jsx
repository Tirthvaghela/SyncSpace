import { DndContext, DragOverlay, KeyboardSensor, MeasuringStrategy, MouseSensor, pointerWithin, TouchSensor, useSensor, useSensors } from '@dnd-kit/core';
import { Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import Can from '../../components/Can.jsx';
import { Button, inputClass } from '../../components/ui/index.jsx';
import { announce } from '../../lib/announce.js';
import { useCan } from '../../lib/can.js';
import { byPosition } from '../../lib/fractional.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { CardBody } from './BoardCard.jsx';
import BoardList from './BoardList.jsx';

const KEYS = { start: ['Space'], cancel: ['Escape'], end: ['Space'] };
// Spoken by our own live region, which also covers remote changes and rollbacks.
const SILENT = { onDragStart() {}, onDragMove() {}, onDragOver() {}, onDragEnd() {}, onDragCancel() {} };
const INSTRUCTIONS = { draggable: 'Press Space to pick up a card. Use the arrow keys to move it, Space to drop it, or Escape to cancel.' };

function AddList() {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const close = () => { setOpen(false); setName(''); };
  const submit = (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    useBoardStore.getState().addList(name.trim());
    close();
  };
  if (!open) return <button type="button" onClick={() => setOpen(true)} className="flex h-14 w-[220px] shrink-0 items-center justify-center gap-1.5 rounded-panel border-2 border-dashed border-strong font-semibold text-text2"><Plus size={16} aria-hidden="true" />Add list</button>;
  return (
    <form onSubmit={submit} className="flex w-[260px] shrink-0 flex-col gap-2 rounded-panel bg-column p-3">
      <input autoFocus aria-label="List name" placeholder="List name" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && close()} className={inputClass} />
      <div className="flex gap-1.5"><Button type="submit" size="sm" disabled={!name.trim()}>Add list</Button><Button size="sm" variant="ghost" onClick={close}>Cancel</Button></div>
    </form>
  );
}

export default function BoardCanvas({ lists, visible, onOpen, addTo, clearAdd }) {
  const canEdit = useCan('card:edit');
  const { moveCard, listName, toggleCollapsed, cards } = useBoardStore();
  const [activeId, setActiveId] = useState(null);
  const [target, setTarget] = useState(null); // { listId, beforeId }
  const keyboard = useRef(null); // { listId, index } while moving with the keys
  const pointer = useRef(null);
  const [addingTo, setAddingTo] = useState(null);

  const byList = useMemo(() => {
    const map = Object.fromEntries(lists.map((l) => [l.id, []]));
    visible.forEach((c) => map[c.listId]?.push(c));
    Object.values(map).forEach((list) => list.sort(byPosition));
    return map;
  }, [lists, visible]);
  // dnd-kit keeps callbacks from when a drag began; this always has current data.
  const live = useRef({});
  live.current = { byList, lists };

  useEffect(() => {
    if (!addTo) return;
    if (canEdit) {
      toggleCollapsed(addTo, false);
      setAddingTo(addTo);
    }
    clearAdd();
  }, [addTo, canEdit, clearAdd, toggleCollapsed]);

  useEffect(() => {
    if (!activeId) return undefined;
    const track = (e) => { const p = e.touches?.[0] ?? e; pointer.current = { x: p.clientX, y: p.clientY }; };
    window.addEventListener('mousemove', track, true);
    window.addEventListener('touchmove', track, true);
    return () => { window.removeEventListener('mousemove', track, true); window.removeEventListener('touchmove', track, true); };
  }, [activeId]);

  const others = (listId, id) => live.current.byList[listId].filter((c) => c.id !== id);
  const nextTarget = (next) => setTarget((prev) => (prev?.listId === next?.listId && prev?.beforeId === next?.beforeId ? prev : next));

  // Which gap is under the pointer.
  function hit(id) {
    const { x, y } = pointer.current ?? {};
    if (x === undefined) return null;
    const column = document.elementsFromPoint(x, y).map((el) => el.closest('[data-list-id]')).find(Boolean);
    if (!column) return null;
    const below = [...column.querySelectorAll('[data-card-id]')].filter((el) => el.dataset.cardId !== id)
      .find((el) => { const r = el.getBoundingClientRect(); return y < r.top + r.height / 2; });
    return { listId: column.dataset.listId, beforeId: below?.dataset.cardId ?? null };
  }

  function coordinateGetter(event, { active, currentCoordinates }) {
    const at = keyboard.current;
    if (!at) return undefined;
    const open = live.current.lists;
    const li = open.findIndex((l) => l.id === at.listId);
    const size = others(at.listId, active).length;
    let next = null;
    if (event.code === 'ArrowUp' && at.index > 0) next = { ...at, index: at.index - 1 };
    if (event.code === 'ArrowDown' && at.index < size) next = { ...at, index: at.index + 1 };
    const side = { ArrowLeft: -1, ArrowRight: 1 }[event.code];
    if (side && open[li + side]) next = { listId: open[li + side].id, index: others(open[li + side].id, active).length };
    if (!event.code.startsWith('Arrow')) return undefined;
    event.preventDefault();
    if (!next) return currentCoordinates;

    keyboard.current = next;
    const siblings = others(next.listId, active);
    if (side) toggleCollapsed(next.listId, false);
    nextTarget({ listId: next.listId, beforeId: siblings[next.index]?.id ?? null });
    const position = `position ${next.index + 1} of ${siblings.length + 1}`;
    announce(side ? `Moved to ${listName(next.listId)}, ${position}.` : `${position[0].toUpperCase()}${position.slice(1)} in ${listName(next.listId)}.`);

    const column = document.querySelector(`[data-list-id="${next.listId}"]`);
    column?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const beside = siblings[next.index] ?? siblings.at(-1);
    const rect = (beside && column?.querySelector(`[data-card-id="${beside.id}"]`) || column)?.getBoundingClientRect();
    return rect ? { x: rect.left + 12, y: rect.top + (siblings[next.index] ? -8 : 24) } : currentCoordinates;
  }

  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter, keyboardCodes: KEYS }),
  );

  function onDragStart({ active, activatorEvent }) {
    const card = cards[active.id];
    setActiveId(active.id);
    useBoardStore.setState({ dragging: true });
    const usingKeys = activatorEvent instanceof KeyboardEvent;
    pointer.current = null;
    keyboard.current = usingKeys ? { listId: card.listId, index: byList[card.listId].findIndex((c) => c.id === card.id) } : null;
    if (usingKeys) announce(`Picked up ${card.id}, ${card.title}. Use arrow keys to move, Space to drop, Escape to cancel.`);
  }
  function finish() {
    setActiveId(null);
    setTarget(null);
    useBoardStore.setState({ dragging: false });
  }
  function onDragEnd({ active }) {
    const id = active.id;
    const at = keyboard.current;
    keyboard.current = null;
    finish();
    if (at) {
      const siblings = others(at.listId, id);
      announce(`Dropped ${id} in ${listName(at.listId)}, position ${at.index + 1} of ${siblings.length + 1}.`);
      moveCard(id, at.listId, siblings[at.index]?.id ?? null);
      // Focus follows the card into its new list.
      requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector(`[data-card-id="${id}"]`)?.focus()));
      return;
    }
    const to = hit(id);
    if (to) moveCard(id, to.listId, to.beforeId);
  }
  function onDragCancel({ active }) {
    if (keyboard.current) announce(`Move cancelled. ${active.id} returned to ${listName(cards[active.id]?.listId)}.`);
    keyboard.current = null;
    finish();
  }

  const activeCard = activeId && cards[activeId];
  return (
    <DndContext sensors={sensors} collisionDetection={pointerWithin} measuring={{ droppable: { strategy: MeasuringStrategy.Always } }} accessibility={{ announcements: SILENT, screenReaderInstructions: INSTRUCTIONS }}
      onDragStart={onDragStart} onDragMove={({ active }) => { if (!keyboard.current) nextTarget(hit(active.id)); }} onDragEnd={onDragEnd} onDragCancel={onDragCancel}>
      <div className="absolute inset-0 flex items-start gap-4 overflow-x-auto overflow-y-hidden pb-1 max-md:snap-x max-md:snap-mandatory" style={activeId ? { scrollSnapType: 'none' } : undefined}>
        {lists.map((list) => (
          <BoardList key={list.id} list={list} cards={byList[list.id]} total={Object.values(cards).filter((c) => c.listId === list.id).length}
            target={target?.listId === list.id ? target : null} activeId={activeId} onOpen={onOpen} adding={addingTo === list.id} setAdding={(on) => setAddingTo(on ? list.id : null)} />
        ))}
        <Can action="list:edit"><AddList /></Can>
      </div>
      <DragOverlay dropAnimation={null} className="pointer-events-none">
        {activeCard && <div aria-hidden="true" className="rotate-2 rounded-card bg-surface p-3 shadow-drag" style={keyboard.current ? { boxShadow: '0 0 0 3px var(--primary), var(--sh-drag)' } : undefined}><CardBody card={activeCard} moving={Boolean(keyboard.current)} /></div>}
      </DragOverlay>
    </DndContext>
  );
}
