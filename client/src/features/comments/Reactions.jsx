import { SmilePlus } from 'lucide-react';
import { cx, Popover } from '../../components/ui/index.jsx';
import { useCan } from '../../lib/can.js';
import { REACTIONS } from '../../lib/reactions.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { memberById } from '../../stores/workspaceStore.js';

const LABEL = Object.fromEntries(REACTIONS.map((r) => [r.emoji, r.label]));
const chip = 'inline-flex h-8 items-center gap-1 rounded-full border px-2 text-[12.5px] font-semibold';

// Who reacted, as a sentence: "Tirth and you reacted with party".
function who(userIds, me, emoji) {
  const names = userIds.map((id) => (id === me ? 'you' : memberById(id)?.firstName ?? 'a former member'));
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} reacted with ${LABEL[emoji]}`;
}

/** The reactions under a comment; people who may comment can add and remove their own. */
export default function Reactions({ comment, me }) {
  const canReact = useCan('comment:create');
  const reactions = comment.reactions ?? [];
  const pending = comment.createdAt === null; // not on the server yet
  const react = (emoji, on) => useBoardStore.getState().reactToComment(comment, emoji, me, on);
  if (!reactions.length && (!canReact || pending)) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5" role="group" aria-label="Reactions">
      {reactions.map(({ emoji, userIds }) => {
        const mine = userIds.includes(me);
        const label = who(userIds, me, emoji);
        const look = cx(chip, mine ? 'border-primary bg-primary-tint text-primary-ink' : 'border-line bg-surface text-ink');
        return canReact
          ? <button key={emoji} type="button" aria-pressed={mine} aria-label={`${label}. ${mine ? 'Remove yours' : 'Add yours'}`} title={label} onClick={() => react(emoji, !mine)} className={cx(look, 'hover:border-primary')}><span aria-hidden="true">{emoji}</span>{userIds.length}</button>
          : <span key={emoji} role="img" aria-label={label} title={label} className={look}><span aria-hidden="true">{emoji}</span>{userIds.length}</span>;
      })}
      {canReact && !pending && (
        <Popover label="Choose a reaction" width={252} trigger={(props) => (
          <button type="button" {...props} aria-label="Add a reaction" title="Add a reaction" className={cx(chip, 'border-transparent text-muted hover:bg-surface hover:text-ink')}><SmilePlus size={15} aria-hidden="true" /></button>
        )}>
          {(close) => (
            <div className="flex gap-0.5">
              {REACTIONS.map(({ emoji, label }) => {
                const mine = reactions.find((r) => r.emoji === emoji)?.userIds.includes(me) ?? false;
                return (
                  <button key={emoji} type="button" aria-pressed={mine} aria-label={label} title={label} onClick={() => { react(emoji, !mine); close(); }}
                    className={cx('flex size-10 items-center justify-center rounded-xl text-xl hover:bg-sunken', mine && 'bg-primary-tint')}>{emoji}</button>
                );
              })}
            </div>
          )}
        </Popover>
      )}
    </div>
  );
}
