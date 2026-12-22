import { Check } from 'lucide-react';
import { cx } from '../../components/ui/index.jsx';
import { TEMPLATES } from './templates.js';

export default function TemplatePicker({ value, onChange }) {
  return (
    <fieldset className="grid grid-cols-2 gap-3 xl:grid-cols-4">
      <legend className="sr-only">Template</legend>
      {TEMPLATES.map(({ id, name, text, bg, columns }) => (
        <label key={id} className={cx('cursor-pointer rounded-modal border-[3px] bg-surface p-2.5 has-focus-visible:outline-2 has-focus-visible:outline-primary', value === id ? 'border-primary' : 'border-line')}>
          <input type="radio" name="template" value={id} checked={value === id} onChange={() => onChange(id)} className="sr-only" />
          <span aria-hidden="true" className="flex h-24 gap-1.5 rounded-[22px] p-3" style={{ background: bg }}>
            {columns.map((n, i) => <span key={i} className="flex flex-1 flex-col gap-1 rounded-xl bg-surface p-1.5"><span className="h-1.5 w-3/5 rounded bg-progress2" />{Array.from({ length: n }, (_, j) => <span key={j} className="h-3 rounded bg-sunken" />)}</span>)}
          </span>
          <span className="flex flex-col gap-1.5 px-2 pt-3 pb-1">
            <span className="display flex min-h-7 items-center justify-between text-[26px]">{name}{value === id && <span className="flex size-7 items-center justify-center rounded-full bg-solid text-on-primary"><Check size={14} strokeWidth={3} /></span>}</span>
            <span className="text-text2">{text}</span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
