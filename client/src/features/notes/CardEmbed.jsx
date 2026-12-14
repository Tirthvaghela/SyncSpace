import { mergeAttributes, Node, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { Kanban } from 'lucide-react';
import { createContext, useContext } from 'react';
import { cx, PriorityPill } from '../../components/ui/index.jsx';

// A card shown inside a live note. The note's document (Yjs, shared by everyone in the note) holds
// only the card's id ("TND-142"): its title, priority and the rest are read when it is shown, from
// the cards of the note's own board, which the reader may open anyway. So nothing goes stale, a
// deleted or moved card shows as unavailable, and an id from another board (pasted or typed by
// anyone) reveals nothing: it is simply not found among this board's cards.
const CARD_ID = /^TND-[1-9]\d{0,15}$/;

/** `{ status: 'loading'|'ready'|'error', cards: Map<id, card>, open(id) }` for the note's board. */
export const CardEmbedContext = createContext({ status: 'loading', cards: new Map(), open: () => {} });

function CardEmbedView({ node, selected }) {
  const { status, cards, open } = useContext(CardEmbedContext);
  const id = node.attrs.cardId;
  const card = CARD_ID.test(id ?? '') ? cards.get(id) : null;
  return (
    <NodeViewWrapper data-testid="card-embed" data-card-id={id ?? ''} contentEditable={false}
      className={cx('my-3 rounded-[18px] bg-primary-tint2', selected && 'outline-2 outline-primary')}>
      {card ? (
        <button type="button" onClick={() => open(card.id)} aria-label={`Open card ${card.id}: ${card.title}`}
          className="flex w-full items-center gap-3 rounded-[18px] px-4 py-3 text-left hover:bg-primary-tint">
          <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-primary text-on-primary"><Kanban size={16} /></span>
          <span className="shrink-0 font-mono text-xs text-text2">{card.id}</span>
          <span className={cx('min-w-0 flex-1 truncate text-[14.5px] font-bold text-ink', card.done && 'line-through')}>{card.title}</span>
          <PriorityPill value={card.priority} />
        </button>
      ) : (
        <p role="note" className="flex items-center gap-3 px-4 py-3 text-[13.5px] text-muted">
          <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-sunken"><Kanban size={16} /></span>
          {status === 'loading' ? 'Loading card…'
            : status === 'error' ? `Couldn't load the board's cards to show ${CARD_ID.test(id ?? '') ? id : 'this card'}.`
              : `${CARD_ID.test(id ?? '') ? id : 'This card'} is unavailable: it was deleted, moved to another board, or isn't on this note's board.`}
        </p>
      )}
    </NodeViewWrapper>
  );
}

export const CardEmbed = Node.create({
  name: 'cardEmbed',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes() {
    return {
      // The only thing stored. Anything that is not a card id is kept but never resolved.
      cardId: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-card-id'),
        renderHTML: (attributes) => ({ 'data-card-id': attributes.cardId }),
      },
    };
  },
  parseHTML() { return [{ tag: 'div[data-card-embed]' }]; },
  renderHTML({ HTMLAttributes }) { return ['div', mergeAttributes(HTMLAttributes, { 'data-card-embed': '' })]; },
  // A click on the card's own button opens the card and is not also an editor selection of the
  // block: leaving the note then would leave the shared document's selection on a block it
  // cannot map back to text (the editor warns while it is torn down).
  addNodeView() { return ReactNodeViewRenderer(CardEmbedView, { stopEvent: ({ event }) => Boolean(event.target?.closest?.('button')) }); },
});
