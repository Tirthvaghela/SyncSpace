import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui/index.jsx';
import { useBoardStore } from '../../stores/boardStore.js';

// TipTap parses the stored HTML through its schema, so scripts and unknown tags never render.
export default function Description({ card, canEdit }) {
  const [editing, setEditing] = useState(false);
  const [empty, setEmpty] = useState(!card.description);
  const editor = useEditor({
    extensions: [StarterKit], content: card.description, editable: false,
    editorProps: { attributes: { 'aria-label': 'Description', role: 'textbox', 'aria-multiline': 'true' } },
    onUpdate: ({ editor: e }) => setEmpty(e.isEmpty),
  });
  useEffect(() => {
    if (!editor || editing) return;
    editor.commands.setContent(card.description, { emitUpdate: false });
    setEmpty(editor.isEmpty);
  }, [editor, card.description, editing]);

  const start = () => { editor.setEditable(true); editor.commands.focus('end'); setEditing(true); };
  const stop = (save) => {
    const html = editor.isEmpty ? '' : editor.getHTML();
    editor.setEditable(false);
    setEditing(false);
    if (save && html !== card.description) useBoardStore.getState().updateCard(card.id, { description: html });
  };
  return (
    <section aria-label="Description" className="flex flex-col items-start gap-2">
      {empty && !editing && <p className="text-muted">No description yet.</p>}
      <div className={`prose-card w-full text-[15.5px] leading-relaxed ${editing ? 'rounded-input border-2 border-primary p-3' : empty ? 'hidden' : ''}`}
        onKeyDown={(e) => { if (e.key === 'Escape' && editing) { e.preventDefault(); stop(false); } }}>
        <EditorContent editor={editor} />
      </div>
      {editing ? <div className="flex gap-2"><Button size="sm" onClick={() => stop(true)}>Save</Button><Button size="sm" variant="ghost" onClick={() => stop(false)}>Cancel</Button></div>
        : canEdit && <Button size="sm" variant="soft" onClick={start}>{empty ? 'Add description' : 'Edit description'}</Button>}
    </section>
  );
}
