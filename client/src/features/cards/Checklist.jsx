import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { CheckBox, cx, SectionTitle } from '../../components/ui/index.jsx';
import { newId } from '../../lib/ids.js';
import { useBoardStore } from '../../stores/boardStore.js';

export default function Checklist({ card, canEdit }) {
  const [text, setText] = useState('');
  const items = card.checklist;
  const done = items.filter((i) => i.done).length;
  const save = (checklist) => useBoardStore.getState().updateCard(card.id, { checklist });
  const add = (e) => {
    e.preventDefault();
    if (!text.trim()) return;
    save([...items, { id: newId('i'), text: text.trim(), done: false }]);
    setText('');
  };
  if (!items.length && !canEdit) return null;
  return (
    <section aria-label="Checklist" className="flex flex-col gap-1">
      <div className="flex items-center gap-2.5 pb-1"><SectionTitle as="h3" className="text-xl">Checklist</SectionTitle><span className="font-mono text-xs text-muted">{done} of {items.length}</span><span aria-hidden="true" className="h-1.5 flex-1 overflow-hidden rounded-full bg-sunken"><span className="block h-full rounded-full bg-primary transition-[width]" style={{ width: `${items.length ? (done / items.length) * 100 : 0}%` }} /></span></div>
      {items.map((item) => (
        <div key={item.id} className="flex items-center rounded-xl hover:bg-sunken">
          <button type="button" role="checkbox" aria-checked={item.done} disabled={!canEdit} onClick={() => save(items.map((i) => (i.id === item.id ? { ...i, done: !i.done } : i)))} className="flex min-h-11 flex-1 items-center gap-2.5 px-2 text-left">
            <CheckBox checked={item.done} /><span className={cx(item.done && 'text-muted line-through')}>{item.text}</span>
          </button>
          {canEdit && <button type="button" aria-label={`Remove ${item.text}`} onClick={() => save(items.filter((i) => i.id !== item.id))} className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted hover:text-danger-ink"><X size={14} /></button>}
        </div>
      ))}
      {canEdit && <form onSubmit={add} className="flex items-center gap-2 px-2"><Plus size={18} aria-hidden="true" className="text-muted" /><input aria-label="Add checklist item" placeholder="Add an item" maxLength={200} value={text} onChange={(e) => setText(e.target.value)} className="h-11 min-w-0 flex-1 rounded-lg bg-transparent px-1" /></form>}
    </section>
  );
}
