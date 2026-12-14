import { useEffect, useRef, useState } from 'react';
import { useBoardStore } from '../../stores/boardStore.js';

const look = 'display w-full text-[40px] leading-[.95] break-words';

export default function TitleEditor({ card, canEdit }) {
  const [editing, setEditing] = useState(false);
  const input = useRef(null);
  useEffect(() => {
    if (!editing) return;
    input.current.focus();
    input.current.style.height = `${input.current.scrollHeight}px`;
  }, [editing]);
  const save = () => {
    const title = input.current.value.trim();
    setEditing(false);
    if (title && title !== card.title) useBoardStore.getState().updateCard(card.id, { title });
  };
  if (!canEdit) return <h2 className={look}>{card.title}</h2>;
  if (!editing) return <h2 className={look}><button type="button" aria-label={`Edit title: ${card.title}`} onClick={() => setEditing(true)} className="w-full rounded-xl text-left uppercase hover:bg-sunken">{card.title}</button></h2>;
  return (
    <textarea ref={input} aria-label="Card title" defaultValue={card.title} maxLength={200} onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); input.current.blur(); } if (e.key === 'Escape') { e.preventDefault(); input.current.value = card.title; input.current.blur(); } }}
      className={`${look} shrink-0 resize-none rounded-xl bg-sunken outline-none`} />
  );
}
