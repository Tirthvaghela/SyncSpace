import { useDroppable } from '@dnd-kit/core';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { Archive, ChevronLeft, ChevronRight, MoreHorizontal, Pencil, Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import Can from '../../components/Can.jsx';
import { Button, cx, MenuItem, Popover } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { useBoardStore } from '../../stores/boardStore.js';
import BoardCard from './BoardCard.jsx';

const VIRTUALIZE_ABOVE = 40;
const small = 'flex size-11 items-center justify-center rounded-xl text-muted hover:bg-surface md:size-9';
const Marker = () => <div aria-hidden="true" data-testid="drop-marker" className="mx-1 h-1 shrink-0 rounded-full bg-primary" />;

function VirtualCards({ cards, scroller, activeId, target, onOpen }) {
  const pinned = cards.findIndex((c) => c.id === activeId);
  const virtual = useVirtualizer({
    count: cards.length, getScrollElement: () => scroller.current, estimateSize: () => 104, overscan: 6, gap: 8, getItemKey: (i) => cards[i].id,
    // The card being dragged must stay mounted while it is scrolled out of view.
    rangeExtractor: (range) => {
      const shown = defaultRangeExtractor(range);
      return pinned === -1 || shown.includes(pinned) ? shown : [...shown, pinned].sort((a, b) => a - b);
    },
  });
  return (
    <div className="relative shrink-0" style={{ height: virtual.getTotalSize() }}>
      {virtual.getVirtualItems().map((row) => {
        const card = cards[row.index];
        return (
          <div key={row.key} data-index={row.index} ref={virtual.measureElement} className="absolute inset-x-0 top-0" style={{ transform: `translateY(${row.start}px)` }}>
            {target?.beforeId === card.id && <div className="absolute inset-x-0 -top-1.5"><Marker /></div>}
            <BoardCard card={card} onOpen={onOpen} />
          </div>
        );
      })}
    </div>
  );
}

function AddCard({ listId, onClose }) {
  const [title, setTitle] = useState('');
  const submit = () => {
    if (!title.trim()) return;
    useBoardStore.getState().addCard(listId, title.trim());
    setTitle('');
  };
  return (
    <div className="flex shrink-0 flex-col gap-2 px-2.5 pb-2.5">
      <textarea autoFocus rows={2} maxLength={200} aria-label="Card title" placeholder="Card title, then Enter" value={title} onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } if (e.key === 'Escape') onClose(); }}
        className="resize-none rounded-card border-2 border-primary bg-surface px-3 py-2.5 font-semibold outline-none" />
      <div className="flex gap-1.5"><Button size="sm" disabled={!title.trim()} onClick={submit}>Add card</Button><Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button></div>
    </div>
  );
}

function Title({ list, renaming, setRenaming }) {
  const save = (value) => {
    setRenaming(false);
    const name = value.trim();
    if (name && name !== list.name) useBoardStore.getState().updateList(list.id, { name });
  };
  if (!renaming) return <h2 className="display min-w-0 truncate pt-0.5 text-2xl leading-none">{list.name}</h2>;
  return (
    <input autoFocus aria-label="List name" defaultValue={list.name} maxLength={60} onFocus={(e) => e.target.select()} onBlur={(e) => save(e.target.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') { e.target.value = list.name; e.target.blur(); } }}
      className="h-9 min-w-0 flex-1 rounded-lg border-2 border-primary bg-surface px-2 font-bold outline-none" />
  );
}

export default function BoardList({ list, cards, total, target, activeId, onOpen, adding, setAdding }) {
  const canEdit = useCan('card:edit');
  const collapsed = useBoardStore((s) => s.collapsed[list.id]);
  const { toggleCollapsed, archiveList } = useBoardStore.getState();
  const { setNodeRef } = useDroppable({ id: `list:${list.id}` });
  const [renaming, setRenaming] = useState(false);
  const scroller = useRef(null);
  const count = cards.length === total ? String(total) : `${cards.length}/${total}`;
  const border = target ? 'border-primary' : 'border-transparent';
  const badge = 'min-w-6 shrink-0 rounded-full bg-surface px-1.5 text-center font-mono text-[11px] leading-[22px] text-text2';

  if (collapsed) {
    return (
      <button ref={setNodeRef} type="button" data-list-id={list.id} onClick={() => toggleCollapsed(list.id)} aria-label={`Expand ${list.name}, ${total} cards`} aria-expanded="false"
        className={cx('flex max-h-[440px] w-[60px] shrink-0 snap-start flex-col items-center gap-3 self-stretch rounded-panel border-2 bg-column py-4', border)}>
        <ChevronRight size={16} aria-hidden="true" /><span className="display text-[22px] [writing-mode:vertical-rl]">{list.name}</span><span className={badge}>{count}</span>
      </button>
    );
  }
  return (
    <section ref={setNodeRef} data-list-id={list.id} aria-label={list.name} className={cx('flex max-h-full w-[min(304px,82vw)] shrink-0 snap-start flex-col rounded-panel border-2 bg-column', border)}>
      <div className="flex items-center gap-2 py-2 pr-1.5 pl-4">
        <Title list={list} renaming={renaming} setRenaming={setRenaming} />
        {!renaming && <span className={badge}>{count}</span>}
        <span className="flex-1" />
        <button type="button" aria-label={`Collapse ${list.name}`} onClick={() => toggleCollapsed(list.id)} className={small}><ChevronLeft size={16} /></button>
        <Can action="list:edit">
          <Popover label={`${list.name} actions`} width={190} align="end" trigger={(props) => <button type="button" {...props} aria-label={`${list.name} actions`} className={small}><MoreHorizontal size={18} /></button>}>
            {(close) => (
              <>
                <MenuItem icon={Plus} onClick={() => { close(); setAdding(true); }}>Add card</MenuItem>
                <MenuItem icon={Pencil} onClick={() => { close(); setRenaming(true); }}>Rename list</MenuItem>
                <MenuItem icon={ChevronLeft} onClick={() => { close(); toggleCollapsed(list.id); }}>Collapse list</MenuItem>
                <MenuItem icon={Archive} danger onClick={() => { close(); archiveList(list.id); }}>Archive list</MenuItem>
              </>
            )}
          </Popover>
        </Can>
      </div>
      <div ref={scroller} className="flex min-h-0 flex-1 flex-col gap-2 overflow-x-hidden overflow-y-auto px-2.5 pt-3 pb-1.5">
        {!cards.length && !adding && <div className="rounded-card border-2 border-dashed border-strong px-3 py-[22px] text-center text-[13px] text-muted">{total ? 'No cards match the filters' : canEdit ? 'Drop cards here' : 'No cards'}</div>}
        {cards.length > VIRTUALIZE_ABOVE
          ? <VirtualCards cards={cards} scroller={scroller} activeId={activeId} target={target} onOpen={onOpen} />
          : cards.map((card) => <div key={card.id} className="flex shrink-0 flex-col gap-2">{target?.beforeId === card.id && <Marker />}<BoardCard card={card} onOpen={onOpen} /></div>)}
        {target && !target.beforeId && <Marker />}
      </div>
      <Can action="card:edit">
        {adding ? <AddCard listId={list.id} onClose={() => setAdding(false)} /> : <button type="button" onClick={() => setAdding(true)} className="mx-2.5 mb-2.5 flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-[14px] text-[13px] font-semibold text-muted hover:bg-surface hover:text-ink"><Plus size={15} aria-hidden="true" />Add card</button>}
      </Can>
    </section>
  );
}
