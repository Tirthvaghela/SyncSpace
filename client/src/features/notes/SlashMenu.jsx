import { Code, Heading1, Heading2, Heading3, Kanban, List, ListOrdered, Quote } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cx } from '../../components/ui/index.jsx';

// "/" in an empty paragraph opens a menu of blocks to insert. Only blocks the editor really has:
// StarterKit's headings, lists, code block and quote, and the card embed (CardEmbed.jsx). Typing
// filters it; arrows move, Enter inserts, Escape closes. The editor hands key presses here first
// (NoteEditorPage's handleKeyDown), so normal typing, undo and the shared document are untouched:
// the menu only replaces the "/…" it was opened with, as one ordinary edit.
const ITEMS = [
  { id: 'h1', label: 'Heading 1', icon: Heading1, words: 'title h1', run: (c) => c.setHeading({ level: 1 }) },
  { id: 'h2', label: 'Heading 2', icon: Heading2, words: 'heading subtitle h2', run: (c) => c.setHeading({ level: 2 }) },
  { id: 'h3', label: 'Heading 3', icon: Heading3, words: 'heading h3', run: (c) => c.setHeading({ level: 3 }) },
  { id: 'bullet', label: 'Bulleted list', icon: List, words: 'bullet unordered list ul', run: (c) => c.toggleBulletList() },
  { id: 'ordered', label: 'Numbered list', icon: ListOrdered, words: 'numbered ordered list ol', run: (c) => c.toggleOrderedList() },
  { id: 'code', label: 'Code block', icon: Code, words: 'code pre snippet', run: (c) => c.toggleCodeBlock() },
  { id: 'quote', label: 'Quote', icon: Quote, words: 'quote blockquote', run: (c) => c.toggleBlockquote() },
  { id: 'card', label: 'Card embed', icon: Kanban, words: 'card embed task board', card: true },
];

// The "/query" being typed, if the cursor is at the end of a top-level paragraph holding only it.
function trigger(editor) {
  if (!editor?.isEditable) return null;
  const { selection } = editor.state;
  const { $from } = selection;
  if (!selection.empty || $from.depth !== 1 || $from.parent.type.name !== 'paragraph') return null;
  const text = $from.parent.textContent;
  if (!/^\/[a-z0-9 ]{0,24}$/i.test(text) || $from.parentOffset !== text.length) return null;
  return { query: text.slice(1).trim().toLowerCase(), from: $from.start(), to: $from.pos };
}

/**
 * The menu for `editor`. `keys.current` is set to this menu's key handler (true when it used the
 * key). `onCard(range)` is called for "Card embed" once the "/…" is removed.
 */
const matching = (at) => (at ? ITEMS.filter((i) => `${i.label} ${i.words}`.toLowerCase().includes(at.query)) : []);

export default function SlashMenu({ editor, keys, onCard }) {
  const [, setTick] = useState(0);
  // Kept in refs as well as rendered: a key can arrive before React has drawn the last letter
  // typed, so the key handler reads the editor and these directly, never a stale render.
  const active = useRef({ query: null, index: 0 });
  const dismissed = useRef(null); // Escape: closed until this "/…" changes
  const onCardRef = useRef(onCard);
  onCardRef.current = onCard;

  useEffect(() => {
    if (!editor) return undefined;
    const rerender = () => setTick((n) => n + 1);
    editor.on('transaction', rerender);
    return () => editor.off('transaction', rerender);
  }, [editor]);

  // The menu as the editor stands right now.
  const current = () => {
    const at = trigger(editor);
    const items = matching(at);
    const open = Boolean(at) && items.length > 0 && dismissed.current !== `${at.from}:${at.query}`;
    if (at && active.current.query !== at.query) active.current = { query: at.query, index: 0 };
    return { at, items, open, index: Math.min(active.current.index, Math.max(0, items.length - 1)) };
  };

  const choose = (item) => {
    const range = trigger(editor);
    if (!range) return;
    const chain = editor.chain().focus().deleteRange({ from: range.from, to: range.to });
    if (item.card) { chain.run(); onCardRef.current(); return; }
    item.run(chain).run();
  };
  const move = (index) => { active.current = { ...active.current, index }; setTick((n) => n + 1); };

  useEffect(() => {
    keys.current = (event) => {
      const { at, items, open, index } = current();
      if (!open) return false;
      if (event.key === 'ArrowDown') { move((index + 1) % items.length); return true; }
      if (event.key === 'ArrowUp') { move((index - 1 + items.length) % items.length); return true; }
      if (event.key === 'Enter' || event.key === 'Tab') { choose(items[index]); return true; }
      if (event.key === 'Escape') { dismissed.current = `${at.from}:${at.query}`; setTick((n) => n + 1); return true; }
      return false;
    };
    return () => { keys.current = null; };
  });

  const { at, items, open, index } = current();

  if (!open) return null;
  const caret = editor.view.coordsAtPos(at.to);
  const below = window.innerHeight - caret.bottom > 340;
  const style = {
    left: Math.max(8, Math.min(caret.left, window.innerWidth - 298)),
    ...(below ? { top: caret.bottom + 6 } : { bottom: window.innerHeight - caret.top + 6 }),
  };
  return createPortal(
    <div data-testid="slash-menu" style={style} className="fixed z-50 flex w-[290px] flex-col rounded-[20px] bg-surface p-2 text-ink shadow-pop">
      <span className="px-2.5 pt-2 pb-1.5 font-mono text-[10.5px] tracking-[.08em] text-text2">INSERT BLOCK</span>
      <ul role="listbox" aria-label="Insert block" id="slash-menu-list">
        {items.map((item, i) => (
          <li key={item.id} role="option" aria-selected={i === index} id={`slash-${item.id}`}
            onMouseDown={(e) => { e.preventDefault(); choose(item); }} onMouseEnter={() => move(i)}
            className={cx('flex h-[38px] cursor-pointer items-center gap-2.5 rounded-xl px-2.5 text-[14px]', i === index ? 'bg-primary-tint font-bold text-primary-ink' : 'font-medium')}>
            <item.icon size={16} aria-hidden="true" />{item.label}
          </li>
        ))}
      </ul>
    </div>,
    document.body,
  );
}
