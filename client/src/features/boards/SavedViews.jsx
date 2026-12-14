import { Bookmark, ChevronDown, Trash2, Users } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button, CheckBox, cx, IconButton, Popover, ScreenState } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { newId } from '../../lib/ids.js';
import { boardsApi } from '../../services/api/boards.js';
import { useAuthStore } from '../../stores/authStore.js';
import { NO_FILTERS, useBoardStore } from '../../stores/boardStore.js';
import { toast } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

// Saved views: a name for the filters and view on screen ("My urgent cards"), kept on the server
// per board. Personal, or shared with everyone who can open the board (members and up may share).
// The person who saved a view may change or delete it; owners and admins may also stop sharing or
// delete a shared one. Read each time the menu opens, so others' shared views are current.

const chip = 'flex h-11 shrink-0 items-center gap-1.5 rounded-full border-[1.5px] px-3.5 text-[13px] font-semibold';
const sameFilters = (a, b) => a.dueThisWeek === b.dueThisWeek
  && [...a.users].sort().join() === [...b.users].sort().join() && [...a.priorities].sort().join() === [...b.priorities].sort().join();

function Menu({ boardId, view, setView, close }) {
  const filters = useBoardStore((s) => s.filters);
  const me = useAuthStore((s) => s.user?.id);
  const { role, members } = useWorkspaceStore();
  const canShare = useCan('card:edit');
  const admin = ['owner', 'admin'].includes(role);
  const [views, setViews] = useState(null);
  const [error, setError] = useState(null);
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = () => {
    setError(null);
    boardsApi.views(boardId).then(setViews, (err) => setError(err.message));
  };
  useEffect(load, [boardId]);

  const apply = (saved) => {
    // People who have left are dropped, so a view can't hide every card unseen.
    const users = saved.filters.users.filter((id) => members.some((m) => m.id === id));
    useBoardStore.getState().setFilters({ ...NO_FILTERS, ...saved.filters, users });
    setView(saved.view);
    close();
  };
  const save = async (e) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    try {
      const created = await boardsApi.createView(boardId, { id: newId('v'), name: name.trim(), shared: canShare && shared, view, filters });
      setViews((list) => [...(list ?? []).filter((v) => v.id !== created.id), created].sort((a, b) => Number(b.shared) - Number(a.shared)));
      setName('');
      toast({ text: `Saved "${created.name}"${created.shared ? ', shared with the team' : ''}` }, 3000);
    } catch (err) {
      toast({ err: true, text: err.message });
    } finally {
      setSaving(false);
    }
  };
  const share = async (saved, on) => {
    try {
      const updated = await boardsApi.updateView(boardId, saved.id, { shared: on });
      // Someone else's view that is no longer shared is no longer theirs to see.
      setViews((list) => (updated.shared || updated.ownerId === me ? list.map((v) => (v.id === updated.id ? updated : v)) : list.filter((v) => v.id !== updated.id)));
    } catch (err) {
      toast({ err: true, text: err.message });
    }
  };
  const remove = async (saved) => {
    try {
      await boardsApi.removeView(boardId, saved.id);
      setViews((list) => list.filter((v) => v.id !== saved.id));
      toast({ text: `Deleted "${saved.name}"` }, 3000);
    } catch (err) {
      toast({ err: true, text: err.message });
    }
  };

  return (
    <div className="flex flex-col gap-2 p-1">
      <ScreenState status={views ? 'ready' : error ? 'error' : 'loading'} error={error} onRetry={load} skeleton={<div className="h-11 animate-shimmer rounded-xl bg-sunken" />}>
        {views && !views.length && <p className="px-1.5 py-1 text-[13px] text-muted">No saved views yet. Set the filters you want, then name them below.</p>}
        {views?.length > 0 && (
          <ul aria-label="Saved views" className="flex flex-col gap-0.5">
            {views.map((saved) => {
              const mine = saved.ownerId === me;
              const current = saved.view === view && sameFilters(saved.filters, filters);
              const owner = mine ? 'you' : members.find((m) => m.id === saved.ownerId)?.firstName ?? 'a former member';
              return (
                <li key={saved.id} className={cx('flex items-center gap-1 rounded-xl pr-1', current && 'bg-primary-tint')}>
                  <button type="button" onClick={() => apply(saved)} aria-current={current || undefined}
                    className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center rounded-xl px-2.5 text-left hover:bg-sunken">
                    <span className="w-full truncate text-[13px] font-semibold">{saved.name}</span>
                    <span className="font-mono text-[11px] text-muted capitalize">{saved.view}{saved.shared ? ` · shared by ${owner}` : ' · only you'}</span>
                  </button>
                  {mine && canShare && (
                    <IconButton label={saved.shared ? `Stop sharing ${saved.name}` : `Share ${saved.name} with the team`} aria-pressed={saved.shared} onClick={() => share(saved, !saved.shared)} className="size-9 text-muted hover:text-ink max-md:size-11"><Users size={15} aria-hidden="true" /></IconButton>
                  )}
                  {!mine && admin && saved.shared && (
                    <IconButton label={`Stop sharing ${saved.name}`} onClick={() => share(saved, false)} className="size-9 text-muted hover:text-ink max-md:size-11"><Users size={15} aria-hidden="true" /></IconButton>
                  )}
                  {(mine || (admin && saved.shared)) && (
                    <IconButton label={`Delete ${saved.name}`} onClick={() => remove(saved)} className="size-9 text-muted hover:text-danger-ink max-md:size-11"><Trash2 size={15} aria-hidden="true" /></IconButton>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </ScreenState>
      <form onSubmit={save} className="flex flex-col gap-2 border-t border-line pt-2.5">
        <label className="flex flex-col gap-1 px-1 text-[12px] font-semibold text-muted">Save what's on screen as
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="e.g. My urgent cards" data-autofocus
            className="h-10 rounded-xl border-[1.5px] border-line bg-surface px-3 text-[13px] font-medium text-ink outline-none focus:border-primary" />
        </label>
        <div className="flex items-center gap-2 px-1">
          {canShare && (
            <button type="button" role="checkbox" aria-checked={shared} onClick={() => setShared(!shared)}
              className="flex min-h-11 flex-1 items-center gap-2 rounded-xl px-1 text-left text-[13px] font-semibold hover:bg-sunken">
              <CheckBox checked={shared} size={18} />Share with the team
            </button>
          )}
          <span className={canShare ? '' : 'flex-1'} />
          <Button type="submit" size="sm" variant="ink" disabled={!name.trim() || saving}>Save view</Button>
        </div>
      </form>
    </div>
  );
}

export default function SavedViews({ boardId, view, setView }) {
  return (
    <Popover label="Saved views" width={320} trigger={(props) => (
      <button type="button" {...props} className={cx(chip, 'border-transparent bg-surface')}><Bookmark size={14} aria-hidden="true" />Views<ChevronDown size={14} aria-hidden="true" /></button>
    )}>
      {(close) => <Menu boardId={boardId} view={view} setView={setView} close={close} />}
    </Popover>
  );
}
