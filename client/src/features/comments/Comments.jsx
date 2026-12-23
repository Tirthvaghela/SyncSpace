import { Bold, Code, Italic, Link2, List, Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import Can from '../../components/Can.jsx';
import { Avatar, Button, cx, IconButton, ScreenState, SectionTitle } from '../../components/ui/index.jsx';
import { announce } from '../../lib/announce.js';
import { stamp } from '../../lib/dates.js';
import { ownsComment } from '../../lib/permissions.js';
import { useAuthStore } from '../../stores/authStore.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import CommentText from './CommentText.jsx';
import Reactions from './Reactions.jsx';

const action = '-my-2 min-h-11 min-w-11 px-1 text-xs font-semibold text-muted hover:text-ink';

// Formatting written as text (CommentText.jsx reads it): wraps the selection, or a placeholder.
const FORMATS = [
  { label: 'Bold', icon: Bold, key: 'b', before: '**', after: '**', placeholder: 'bold text' },
  { label: 'Italic', icon: Italic, key: 'i', before: '_', after: '_', placeholder: 'italic text' },
  { label: 'Code', icon: Code, key: 'e', before: '`', after: '`', placeholder: 'code' },
  { label: 'Link', icon: Link2, before: '[', after: '](https://)', placeholder: 'link text' },
  { label: 'Bulleted list', icon: List, list: true },
];

function Composer({ card, draft, setDraft, editing, stopEditing, input }) {
  const me = useAuthStore((s) => s.user);
  const members = useWorkspaceStore((s) => s.members);
  const [index, setIndex] = useState(0);
  const [closedAt, setClosedAt] = useState(null);
  const query = /(?:^|\s)@(\w*)$/.exec(draft)?.[1];
  const options = query === undefined || closedAt === draft ? [] : members.filter((m) => m.id !== me.id && m.name.toLowerCase().includes(query.toLowerCase()));
  const active = Math.min(index, options.length - 1);

  const pick = (user) => {
    setDraft(draft.replace(/@\w*$/, `@${user.firstName} `));
    setIndex(0);
    input.current.focus();
  };
  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    const { addComment, editComment } = useBoardStore.getState();
    if (editing) {
      if (text !== editing.text) editComment(editing, text);
    } else {
      addComment(card.id, me, text);
      announce('Comment sent.');
    }
    setDraft('');
    stopEditing();
  };
  const format = ({ before, after, placeholder, list }) => {
    const el = input.current;
    const { selectionStart: start, selectionEnd: end } = el;
    let next; let from; let to;
    if (list) {
      // "- " at the start of every selected line (or the current one).
      const lineStart = draft.lastIndexOf('\n', start - 1) + 1;
      const chosen = draft.slice(lineStart, end).split('\n').map((l) => (/^\s*[-*] /.test(l) ? l : `- ${l}`)).join('\n');
      next = draft.slice(0, lineStart) + chosen + draft.slice(end);
      from = lineStart + chosen.length; to = from;
    } else {
      const chosen = draft.slice(start, end) || placeholder;
      next = draft.slice(0, start) + before + chosen + after + draft.slice(end);
      from = start + before.length; to = from + chosen.length;
    }
    if (next.length > 4000) return;
    setDraft(next);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(from, to); });
  };
  const onKeyDown = (e) => {
    const shortcut = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && FORMATS.find((f) => f.key === e.key.toLowerCase());
    if (shortcut) {
      e.preventDefault();
      format(shortcut);
    } else if (options.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setIndex((active + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
    } else if (options.length && (e.key === 'Enter' || e.key === 'Tab')) {
      e.preventDefault();
      pick(options[active]);
    } else if (e.key === 'Escape' && (options.length || editing)) {
      e.preventDefault();
      e.stopPropagation();
      if (options.length) setClosedAt(draft);
      else { setDraft(''); stopEditing(); }
    } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  return (
    <div className="relative flex flex-col rounded-[20px] border-[1.5px] border-line focus-within:border-primary">
      <textarea ref={input} rows={2} maxLength={4000} value={draft} onChange={(e) => { setDraft(e.target.value); setIndex(0); }} onKeyDown={onKeyDown}
        aria-label={editing ? 'Edit comment' : 'Write a comment'} placeholder="Write a comment. Type @ to mention someone." aria-controls="mention-list" aria-autocomplete="list"
        aria-activedescendant={options.length ? `mention-${options[active].id}` : undefined} className="resize-none bg-transparent px-3.5 py-3 outline-none" />
      <div className="flex items-center gap-2 p-1.5 pl-1.5">
        <div role="toolbar" aria-label="Formatting" className="flex">
          {FORMATS.map((f) => (
            <IconButton key={f.label} label={f.key ? `${f.label} (Ctrl+${f.key.toUpperCase()})` : f.label} onMouseDown={(e) => e.preventDefault()} onClick={() => format(f)} className="size-9 text-muted hover:text-ink max-md:size-11"><f.icon size={15} aria-hidden="true" /></IconButton>
          ))}
        </div>
        <span className="flex-1 font-mono text-[11px] text-muted max-sm:sr-only">{editing ? 'Editing · Esc to cancel' : 'Enter to send · Shift+Enter for a new line'}</span><Button variant="ink" size="sm" disabled={!draft.trim()} onClick={submit}><Send size={14} aria-hidden="true" />Send</Button></div>
      <div id="mention-list" role="listbox" aria-label="Mention someone" hidden={!options.length} className="absolute bottom-[calc(100%+8px)] left-3 z-10 w-[280px] max-w-[calc(100%-24px)] rounded-[18px] bg-surface p-2 shadow-pop">
        {options.map((u, i) => (
          <div key={u.id} id={`mention-${u.id}`} role="option" aria-selected={i === active} onMouseDown={(e) => { e.preventDefault(); pick(u); }} className={cx('flex min-h-11 cursor-pointer items-center gap-2 rounded-xl px-2 text-[13px] font-semibold', i === active && 'bg-sunken')}>
            <Avatar user={u} size={24} /><span className="flex-1">{u.name}</span><span className="font-mono text-[11px] text-muted capitalize">{u.role}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Comments({ card }) {
  const comments = useBoardStore((s) => s.comments[card.id]);
  const members = useWorkspaceStore((s) => s.members);
  const me = useAuthStore((s) => s.user);
  const [error, setError] = useState(null);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(null);
  const input = useRef(null);

  const load = () => { setError(null); useBoardStore.getState().loadComments(card.id).catch((err) => setError(err.message)); };
  useEffect(load, [card.id]);
  const edit = (comment, text) => { setEditing(comment); setDraft(text); input.current?.focus(); };
  const status = comments ? 'ready' : error ? 'error' : 'loading';
  return (
    <section aria-label="Comments" className="flex flex-col gap-3.5">
      <SectionTitle as="h3" className="text-xl">Comments <span className="font-mono text-xs font-medium text-muted">{comments?.length ?? ''}</span></SectionTitle>
      <ScreenState status={status} error={error} onRetry={load}>
        {comments && !comments.length && <p className="text-[13px] text-muted">No comments yet.</p>}
        {comments?.map((c) => {
          const author = members.find((m) => m.id === c.authorId) ?? { name: 'Former member', initials: '?', color: 'var(--line)' };
          return (
            <article key={c.id} data-testid="comment" aria-label={`Comment by ${author.name}`} className={cx('flex gap-2.5', c.reply && 'ml-[38px]')}>
              <Avatar user={author} size={30} />
              <div className="flex min-w-0 flex-1 flex-col gap-1 rounded-[4px_18px_18px_18px] bg-sunken px-3.5 py-2.5">
                <div className="flex flex-wrap items-baseline gap-x-2"><span className="text-[13px] font-bold">{author.name}</span><span className="font-mono text-[11px] text-muted">{c.createdAt ? stamp(c.createdAt) : 'just now'}{c.edited && ' (edited)'}</span></div>
                <CommentText text={c.text} />
                <Reactions comment={c} me={me.id} />
                <Can action="comment:create">
                  <div className="flex gap-2">
                    <button type="button" className={action} onClick={() => edit(null, `@${author.firstName ?? ''} `)}>Reply</button>
                    {ownsComment(me.id, c) && <><button type="button" className={action} onClick={() => edit(c, c.text)}>Edit</button><button type="button" className={cx(action, 'text-danger-ink')} onClick={() => useBoardStore.getState().deleteComment(c)}>Delete</button></>}
                  </div>
                </Can>
              </div>
            </article>
          );
        })}
      </ScreenState>
      <Can action="comment:create"><Composer card={card} draft={draft} setDraft={setDraft} editing={editing} stopEditing={() => setEditing(null)} input={input} /></Can>
    </section>
  );
}
