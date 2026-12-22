import { Lock, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Avatar, Button, IconButton, ScreenState, SectionTitle, Skeleton, StateCard, useFocusTrap } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { shortDate, stamp } from '../../lib/dates.js';
import { useResource } from '../../lib/useResource.js';
import { cardsApi } from '../../services/api/cards.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Comments from '../comments/Comments.jsx';
import Attachments from './Attachments.jsx';
import CardFields from './CardFields.jsx';
import CardViewers from './CardViewers.jsx';
import Checklist from './Checklist.jsx';
import TitleEditor from './TitleEditor.jsx';

const Description = lazy(() => import('./Description.jsx'));
const isNarrow = () => window.matchMedia('(max-width: 767px)').matches;

// A full-screen sheet on phones, where it is modal and traps focus.
function SheetTrap({ target, onClose }) {
  useFocusTrap(target, onClose);
  return null;
}

function Conflict() {
  const { conflict, setConflict } = useBoardStore();
  const user = useWorkspaceStore((s) => s.members.find((m) => m.id === conflict.userId));
  return (
    <div role="status" className="flex items-start gap-2.5 rounded-[18px] bg-conflict px-3.5 py-3 text-[13px] text-on-conflict">
      <Avatar user={user} size={24} /><span className="flex-1">{conflict.text}</span><Button size="sm" variant="surface" onClick={() => setConflict(null)}>Got it</Button>
    </div>
  );
}

function ActivityList({ cardId }) {
  const version = useBoardStore((s) => s.cards[cardId]?.version);
  const members = useWorkspaceStore((s) => s.members);
  const { status, data, error, reload } = useResource(() => cardsApi.activity(cardId), [cardId, version]);
  return (
    <section aria-label="Activity" className="flex flex-col gap-2.5">
      <SectionTitle as="h3" className="text-xl">Activity</SectionTitle>
      <ScreenState status={status} error={error} onRetry={reload}>
        {data && !data.length && <p className="text-[13px] text-muted">No activity yet.</p>}
        {data?.map((a) => {
          const who = members.find((m) => m.id === a.userId);
          return <div key={a.id} className="flex gap-2.5 text-[13px] text-text2"><span aria-hidden="true" className="mt-1 size-2.5 shrink-0 rounded-full" style={{ background: who?.color }} /><span><b className="text-ink">{who?.firstName ?? 'Someone'}</b> {a.text} <span className="font-mono text-[11px] text-muted">{stamp(a.createdAt)}</span></span></div>;
        })}
      </ScreenState>
    </section>
  );
}

export default function CardPane({ cardId, onClose }) {
  const card = useBoardStore((s) => s.cards[cardId]);
  const listName = useBoardStore((s) => s.lists.find((l) => l.id === card?.listId)?.name);
  const conflict = useBoardStore((s) => s.conflict?.cardId === cardId);
  const canEdit = useCan('card:edit');
  const me = useAuthStore((s) => s.user);
  const [narrow, setNarrow] = useState(isNarrow);
  const pane = useRef(null);

  useEffect(() => {
    const onResize = () => setNarrow(isNarrow());
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  useEffect(() => { pane.current.focus({ preventScroll: true }); }, []);
  // Dialogs and popovers stop Escape themselves, so this only sees the pane's own.
  useEffect(() => {
    const onKeyDown = (e) => { if (e.key === 'Escape' && !e.defaultPrevented && !useBoardStore.getState().dragging) onClose(); };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <aside ref={pane} role={narrow ? 'dialog' : 'complementary'} aria-modal={narrow || undefined} aria-label={card?.title ?? 'Card'} tabIndex={-1} data-testid="card-pane"
      className="flex animate-slide flex-col overflow-hidden bg-surface shadow-pop outline-none max-md:fixed max-md:inset-0 max-md:z-30 md:absolute md:inset-y-0 md:right-0 md:z-10 md:w-[min(500px,100%)] md:rounded-pane xl:static xl:shrink-0">
      {narrow && <SheetTrap target={pane} onClose={onClose} />}
      <div className="flex items-center gap-2.5 px-5 pt-4">
        <span className="font-mono text-xs text-muted">{cardId}</span>
        {listName && <span className="rounded-full bg-sunken px-2.5 text-xs leading-6 font-semibold whitespace-nowrap text-text2">{listName}</span>}
        {card?.done && card.completedAt && <span data-testid="card-completed" title={new Date(card.completedAt).toLocaleString()} className="rounded-full bg-primary-tint px-2.5 text-xs leading-6 font-semibold whitespace-nowrap text-primary-ink">Completed {shortDate(card.completedAt)}</span>}
        <span className="flex-1" />
        <CardViewers cardId={cardId} me={me.id} />
        <IconButton label="Close" onClick={onClose} className="bg-sunken"><X size={18} /></IconButton>
      </div>
      {!card ? <div className="p-5"><StateCard title="Card not found" text="It may have been deleted."><Button onClick={onClose}>Back to the board</Button></StateCard></div> : (
        <div className="flex min-h-0 flex-1 flex-col gap-[22px] overflow-x-hidden overflow-y-auto px-5 pt-3.5 pb-6">
          <TitleEditor card={card} canEdit={canEdit} />
          {conflict && <Conflict />}
          <CardFields card={card} canEdit={canEdit} />
          <Suspense fallback={<Skeleton className="h-20" />}><Description key={canEdit} card={card} canEdit={canEdit} /></Suspense>
          <Checklist card={card} canEdit={canEdit} />
          <Attachments card={card} canEdit={canEdit} />
          <Comments card={card} />
          {!canEdit && <p className="flex items-center gap-2 rounded-[18px] bg-sunken px-3.5 py-3 text-[13px] text-text2"><Lock size={15} aria-hidden="true" />You have view-only access. Ask an admin if you need to comment.</p>}
          <ActivityList cardId={cardId} />
        </div>
      )}
    </aside>
  );
}
