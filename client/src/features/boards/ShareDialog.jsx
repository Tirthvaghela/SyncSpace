import { useState } from 'react';
import { Avatar, Button, Dialog, inputClass, ScreenState } from '../../components/ui/index.jsx';
import { newMutationId } from '../../lib/ids.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { FormAlert } from '../auth/parts.jsx';

// Who among the workspace's Viewers may open this board (owners and admins: 'board:share').
// The list comes from the server (GET /boards/:id/viewers), never from `sharedWithGuests`, and
// changes only with the server's answer. When a Viewer is made a member or removed meanwhile
// (workspace:member-* events change the members), the list is loaded again.
export default function ShareDialog({ boardId, onClose }) {
  const members = useWorkspaceStore((s) => s.members);
  const viewerIds = members.filter((m) => m.role === 'viewer').map((m) => m.id).join();
  const { status, data, error: loadError, reload, setData } = useResource(() => boardsApi.viewers(boardId), [boardId, viewerIds]);
  const [choice, setChoice] = useState('');
  const [busy, setBusy] = useState(null); // the person being shared or unshared
  const [error, setError] = useState(null);

  const shared = data?.viewers ?? [];
  const eligible = members.filter((m) => m.role === 'viewer' && !shared.some((v) => v.id === m.id));
  const selected = eligible.some((m) => m.id === choice) ? choice : '';

  const change = async (userId, request) => {
    if (busy) return;
    setBusy(userId);
    setError(null);
    try {
      const { viewers } = await request(boardId, userId, newMutationId());
      setData(() => ({ viewers }));
      setChoice('');
    } catch (err) {
      setError(err.message);
      // A role changed or someone left meanwhile: show what is true now.
      if ([400, 404, 409].includes(err.status)) {
        reload();
        useWorkspaceStore.getState().load().catch(() => {});
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog title="Share board" onClose={onClose}>
      <ScreenState status={status} error={loadError} onRetry={reload}>
        <div className="flex flex-col gap-4">
          <FormAlert>{error}</FormAlert>
          <p className="text-[13px] leading-relaxed text-text2">Owners, admins and members see every board. Viewers see only the boards shared with them.</p>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (selected) change(selected, boardsApi.share); }}>
            <select aria-label="Viewer to share with" value={selected} onChange={(e) => setChoice(e.target.value)} disabled={!eligible.length || Boolean(busy)} className={`${inputClass} flex-1`}>
              <option value="">{eligible.length ? 'Choose a viewer' : 'No other viewers to share with'}</option>
              {eligible.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <Button type="submit" disabled={!selected} busy={busy === selected && Boolean(selected)}>Share</Button>
          </form>
          <section aria-label="People with access">
            <h3 className="eyebrow mb-2">Viewers with access</h3>
            {!shared.length && <p className="text-[13px] text-muted">Not shared with any viewer yet.</p>}
            <ul className="flex flex-col gap-1.5">
              {shared.map((viewer) => (
                <li key={viewer.id} data-viewer-id={viewer.id} className="flex items-center gap-3 rounded-xl bg-sunken px-3 py-2">
                  <Avatar user={viewer} size={30} />
                  <span className="min-w-0 flex-1"><span className="block font-semibold">{viewer.name}</span><span className="block truncate text-[12px] text-muted">{viewer.email}</span></span>
                  <Button variant="ghost" size="sm" busy={busy === viewer.id} disabled={Boolean(busy)} onClick={() => change(viewer.id, boardsApi.unshare)}>Remove access</Button>
                </li>
              ))}
            </ul>
          </section>
          <div className="flex justify-end"><Button variant="ghost" onClick={onClose}>Done</Button></div>
        </div>
      </ScreenState>
    </Dialog>
  );
}
