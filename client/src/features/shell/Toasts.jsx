import { Undo2, X } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Avatar, Button } from '../../components/ui/index.jsx';
import { useUiStore } from '../../stores/uiStore.js';

export default function Toasts() {
  const { toasts, dismiss } = useUiStore();
  const navigate = useNavigate();
  return (
    <div className="pointer-events-none fixed inset-x-3 bottom-24 z-[60] flex flex-col-reverse items-center gap-2 lg:bottom-[22px]">
      {toasts.map(({ id, user, err, text, action, run, to }) => (
        <div key={id} role="status" className="pointer-events-auto flex w-full max-w-[580px] animate-in items-center gap-2.5 rounded-panel bg-panel py-1.5 pr-1.5 pl-4 text-[13.5px] text-on-panel shadow-drag sm:w-auto sm:min-w-[360px]">
          {user && <Avatar user={user} size={24} />}
          {err && <Undo2 size={16} className="shrink-0 text-panel-danger" aria-hidden="true" />}
          <span className="flex-1">{text}</span>
          {action && <Button size="sm" variant="accent" onClick={() => { dismiss(id); run?.(); if (to) navigate(to); }}>{action}</Button>}
          <button type="button" aria-label="Dismiss" onClick={() => dismiss(id)} className="flex size-11 shrink-0 items-center justify-center rounded-full text-panel-muted hover:bg-panel2"><X size={15} /></button>
        </div>
      ))}
    </div>
  );
}
