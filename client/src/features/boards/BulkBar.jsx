import { Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { Avatar, Button, Dialog, IconButton, MenuItem, Popover, PRIORITIES, PRIORITY_ORDER } from '../../components/ui/index.jsx';
import { useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

export default function BulkBar({ visible, lists }) {
  const { selected, setSelecting, moveCard, updateCard, deleteCards, cards } = useBoardStore();
  const members = useWorkspaceStore((s) => s.members);
  const [confirming, setConfirming] = useState(false);
  const ids = selected.filter((id) => cards[id]);
  const each = (fn) => (close) => { ids.forEach(fn); close(); };
  const menu = (label, items) => (
    <Popover label={label} trigger={(props) => <Button size="sm" variant="soft" disabled={!ids.length} {...props}>{label}</Button>}>{items}</Popover>
  );
  return (
    <div role="toolbar" aria-label="Bulk actions" className="fixed inset-x-3 bottom-24 z-30 mx-auto flex w-fit max-w-[calc(100%-24px)] flex-wrap items-center justify-center gap-2 rounded-panel bg-surface p-2 shadow-pop lg:bottom-6">
      <span role="status" className="px-2 font-mono text-xs">{ids.length} selected</span>
      <Button size="sm" variant="ghost" onClick={() => useBoardStore.setState({ selected: visible.map((c) => c.id) })}>Select all shown</Button>
      {menu('Move to', (close) => lists.map((l) => <MenuItem key={l.id} onClick={() => each((id) => moveCard(id, l.id, null, { quiet: true }))(close)}>{l.name}</MenuItem>))}
      {menu('Priority', (close) => PRIORITY_ORDER.map((p) => <MenuItem key={p} icon={PRIORITIES[p].icon} onClick={() => each((id) => updateCard(id, { priority: p }))(close)}>{PRIORITIES[p].label}</MenuItem>))}
      {menu('Assign', (close) => members.filter((m) => m.role !== 'viewer').map((m) => (
        <MenuItem key={m.id} onClick={() => each((id) => { if (!cards[id].assigneeIds.includes(m.id)) updateCard(id, { assigneeIds: [...cards[id].assigneeIds, m.id] }); })(close)}><Avatar user={m} size={24} />{m.name}</MenuItem>
      )))}
      <IconButton label="Delete selected cards" disabled={!ids.length} onClick={() => setConfirming(true)} className="text-danger-ink"><Trash2 size={17} /></IconButton>
      <IconButton label="Stop selecting" onClick={() => setSelecting(false)}><X size={17} /></IconButton>
      {confirming && (
        <Dialog title="Delete cards" onClose={() => setConfirming(false)}>
          <p className="text-text2">Delete {ids.length} card{ids.length > 1 ? 's' : ''} and their comments? This can't be undone.</p>
          <div className="mt-5 flex justify-end gap-2"><Button variant="ghost" onClick={() => setConfirming(false)}>Cancel</Button><Button variant="danger" onClick={() => { deleteCards(ids); setConfirming(false); setSelecting(false); }}>Delete {ids.length}</Button></div>
        </Dialog>
      )}
    </div>
  );
}
