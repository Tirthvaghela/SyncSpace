// A comment's text with light formatting, written as plain text and kept as plain text (search,
// notifications and emails quote it as typed):
//   **bold**   _italic_   `code`   [text](https://…)   https://… on its own
//   lines starting with "- " or "1. " make a list; ``` on a line of its own starts and ends code.
// Built as React elements, never as HTML, so nothing in a comment can run or style the page.
// Links open http and https addresses only.

const INLINE = new RegExp([
  /`([^`\n]+)`/.source, // 1: code
  /\*\*([^*\n]+?)\*\*/.source, // 2: bold
  /(?<![\w*])_([^_\n]+?)_(?![\w])/.source, // 3: italic (snake_case words are left alone)
  /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/.source, // 4, 5: [text](url)
  /(https?:\/\/[^\s<]*[^\s<.,;:!?)\]'"])/.source, // 6: a bare address, without trailing punctuation
  /(@\w+)/.source, // 7: a mention
].join('|'), 'g');

const LINK = 'font-semibold text-link underline underline-offset-2 hover:no-underline';
const link = (href, text, key) => <a key={key} href={href} target="_blank" rel="noopener noreferrer nofollow" className={LINK}>{text}</a>;

export function Inline({ text }) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = m.index;
    if (m[1] !== undefined) out.push(<code key={key} className="rounded-md bg-surface px-1 py-px font-mono text-[0.92em]">{m[1]}</code>);
    else if (m[2] !== undefined) out.push(<strong key={key} className="font-bold"><Inline text={m[2]} /></strong>);
    else if (m[3] !== undefined) out.push(<em key={key}><Inline text={m[3]} /></em>);
    else if (m[4] !== undefined) out.push(link(m[5], m[4], key));
    else if (m[6] !== undefined) out.push(link(m[6], m[6], key));
    else out.push(<span key={key} className="font-semibold text-link">{m[7]}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const BULLET = /^\s*[-*] +(.*)$/;
const NUMBER = /^\s*\d+[.)] +(.*)$/;
const FENCE = /^\s*```\s*$/;

/** Splits the text into paragraphs, lists and code blocks. */
function blocks(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (FENCE.test(line)) {
      const end = lines.findIndex((l, j) => j > i && FENCE.test(l));
      if (end !== -1) {
        out.push({ type: 'code', text: lines.slice(i + 1, end).join('\n') });
        i = end;
        continue;
      }
    }
    const kind = BULLET.test(line) ? 'ul' : NUMBER.test(line) ? 'ol' : null;
    if (kind) {
      const items = [];
      const pattern = kind === 'ul' ? BULLET : NUMBER;
      while (i < lines.length && pattern.test(lines[i])) { items.push(pattern.exec(lines[i])[1]); i += 1; }
      i -= 1;
      out.push({ type: kind, items });
      continue;
    }
    const prev = out.at(-1);
    if (prev?.type === 'p') prev.lines.push(line);
    else out.push({ type: 'p', lines: [line] });
  }
  // Blank lines only separate blocks.
  return out.map((b) => (b.type === 'p' ? { ...b, text: b.lines.join('\n').replace(/^\n+|\n+$/g, '') } : b)).filter((b) => b.type !== 'p' || b.text);
}

export default function CommentText({ text }) {
  return (
    <div className="flex flex-col gap-1.5 break-words">
      {blocks(text).map((b, i) => {
        if (b.type === 'code') return <pre key={i} className="overflow-x-auto rounded-xl bg-surface px-3 py-2 font-mono text-[12.5px] whitespace-pre">{b.text}</pre>;
        if (b.type === 'ul' || b.type === 'ol') {
          const List = b.type;
          return <List key={i} className={b.type === 'ul' ? 'list-disc pl-5' : 'list-decimal pl-5'}>{b.items.map((item, j) => <li key={j}><Inline text={item} /></li>)}</List>;
        }
        return <p key={i} className="whitespace-pre-wrap"><Inline text={b.text} /></p>;
      })}
    </div>
  );
}
