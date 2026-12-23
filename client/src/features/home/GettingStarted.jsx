import { X } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckBox, cx, IconButton, Panel, SectionTitle } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useUiStore } from '../../stores/uiStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { MOD } from '../shell/shortcuts.js';

// Home's "Get started" tips for a new workspace: a few first steps, only those this person's role
// allows, each marked done from what Home already loaded (boards and their card counts, the
// members) or, for search, from this browser. Gone once every step is done, or when hidden (kept
// per person and workspace in this browser).
const ACTION = 'inline-flex h-11 shrink-0 items-center rounded-full bg-sunken px-4 text-[13px] font-semibold text-ink hover:opacity-90 md:h-9';
const hiddenKey = (userId, workspaceId) => `syncspace.tips.hidden.${userId}.${workspaceId}`;
const readHidden = (key) => { try { return localStorage.getItem(key) === '1'; } catch { return false; } };

export default function GettingStarted({ boards }) {
  const userId = useAuthStore((s) => s.user?.id);
  const { workspace, members } = useWorkspaceStore();
  const { searchTried, setPalette } = useUiStore();
  const canCreateBoard = useCan('board:create');
  const canEditCards = useCan('card:edit');
  const canInvite = useCan('workspace:invite');
  const key = hiddenKey(userId, workspace?.id);
  const [hiddenNow, setHiddenNow] = useState(null); // the key hidden during this visit
  const hidden = hiddenNow === key || readHidden(key); // per workspace, so switching re-reads it

  const firstBoard = boards[0];
  const steps = [
    canCreateBoard && { id: 'board', title: 'Create a board', text: 'A board holds the lists your cards move through.', done: boards.length > 0, to: '/boards', action: 'Create a board' },
    canEditCards && { id: 'card', title: 'Add a card', text: 'A card is one piece of work: give it a person, a due date and a priority.', done: boards.some((b) => b.counts?.total > 0), to: firstBoard ? `/b/${firstBoard.id}` : '/boards', action: firstBoard ? `Open ${firstBoard.name}` : 'Go to Boards' },
    canInvite && { id: 'invite', title: 'Invite your team', text: 'Boards and notes update live for everyone in the workspace.', done: members.length > 1, to: '/members', action: 'Invite people' },
    { id: 'search', title: 'Find anything', text: `Press ${MOD} K or / to search cards, notes and commands, and ? to see every shortcut.`, done: searchTried, run: () => setPalette(true), action: 'Try search' },
  ].filter(Boolean);
  const done = steps.filter((s) => s.done).length;

  if (hidden || done === steps.length) return null;
  const hide = () => {
    try { localStorage.setItem(key, '1'); } catch { /* hidden for this visit only */ }
    setHiddenNow(key);
  };

  return (
    <Panel aria-labelledby="getting-started" className="flex flex-col gap-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <SectionTitle id="getting-started">Get started</SectionTitle>
          <p className="text-[13px] text-muted">{done} of {steps.length} done</p>
        </div>
        <IconButton label="Hide these tips" onClick={hide} className="-mr-2 -mt-2"><X size={18} aria-hidden="true" /></IconButton>
      </div>
      <div role="progressbar" aria-label="Get started progress" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={done} className="h-2 overflow-hidden rounded-full bg-sunken">
        <span className="block h-full rounded-full bg-primary transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <ol className="flex flex-col gap-1">
        {steps.map((step) => (
          <li key={step.id} data-step={step.id} data-done={step.done || undefined} className="flex items-center gap-3 rounded-2xl px-1 py-2">
            <CheckBox checked={step.done} />
            <div className="min-w-0 flex-1">
              <div className={cx('font-bold', step.done && 'text-muted line-through')}>{step.title}<span className="sr-only">{step.done ? ' (done)' : ''}</span></div>
              {!step.done && <p className="text-[13px] text-muted">{step.text}</p>}
            </div>
            {!step.done && (step.to
              ? <Link to={step.to} className={ACTION}>{step.action}</Link>
              : <button type="button" onClick={step.run} className={ACTION}>{step.action}</button>)}
          </li>
        ))}
      </ol>
    </Panel>
  );
}
