import { useMemo } from 'react';
import { AvatarStack } from '../../components/ui/index.jsx';
import { usePresenceStore } from '../../stores/presenceStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

// Who else has this card open right now (presence, services/realtime/presence.js), so two people
// don't edit the same card without knowing. Each person once, however many tabs they have here.
// A polite status: screen readers hear when someone opens or leaves the card.

const MAX_SHOWN = 3;

function sentence(people) {
  const names = people.map((p) => p.firstName);
  if (names.length === 1) return `${names[0]} is here`;
  if (names.length <= MAX_SHOWN) return `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are here`;
  return `${names.slice(0, MAX_SHOWN - 1).join(', ')} and ${names.length - MAX_SHOWN + 1} others are here`;
}

export default function CardViewers({ cardId, me }) {
  const tabs = usePresenceStore((s) => s.tabs);
  const members = useWorkspaceStore((s) => s.members);
  const people = useMemo(() => {
    const ids = [...new Set(Object.values(tabs).filter((t) => t.cardId === cardId && t.userId !== me).map((t) => t.userId))];
    return ids.map((id) => members.find((m) => m.id === id)).filter(Boolean);
  }, [tabs, members, cardId, me]);
  const text = people.length ? sentence(people) : '';
  return (
    <span role="status" data-testid="card-viewers" className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-text2">
      {/* The names are in the sentence; the faces would only repeat them to a screen reader. */}
      {people.length > 0 && <span aria-hidden="true"><AvatarStack users={people.slice(0, MAX_SHOWN)} size={24} /></span>}
      <span className="truncate" title={people.map((p) => p.name).join(', ')}>{text}</span>
    </span>
  );
}
