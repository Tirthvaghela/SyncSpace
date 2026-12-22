import { Check } from 'lucide-react';
import { MenuItem, Popover } from '../../components/ui/index.jsx';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';

// The dark pill at the bottom right of the Timeline page, as the design reference. In the
// reference it switches the prototype's pages; here it switches this board's pages (its views),
// so the board, its filters and its actions, which the Timeline page doesn't show, stay one click
// away. `views` are BoardPage's view tabs.
export default function BoardViewsPill({ views, view, onChange }) {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const current = views.find((v) => v.id === view) ?? views[0];
  return (
    // Floating at the bottom right on a desktop; below the chart on smaller screens, where it would
    // otherwise cover the chart's last rows (and the bottom navigation sits there).
    <div className="flex justify-end pt-3 lg:fixed lg:right-5 lg:bottom-5 lg:z-30 lg:pt-0">
      <Popover label="Board pages" width={220} align="end" trigger={(props) => (
        <button type="button" {...props} data-testid="board-pages" aria-label={`${current.label}: switch to another page of this board`}
          className="flex h-12 items-center gap-2.5 rounded-full bg-panel py-2 pr-4 pl-2 text-[15px] font-bold text-on-panel shadow-[0_16px_36px_rgba(11,16,32,.3)]">
          <span aria-hidden="true" className="display flex size-8 shrink-0 items-center justify-center rounded-full bg-accent text-[15px] text-on-accent">{workspace?.badge}</span>
          {current.label}
          <span aria-hidden="true" className="font-mono text-[11px] font-medium text-accent">PAGES</span>
        </button>
      )}>
        {(close) => views.map(({ id, label, icon }) => (
          <MenuItem key={id} icon={icon} aria-current={id === current.id ? 'page' : undefined} onClick={() => { close(); onChange(id); }}>
            <span className="flex-1">{label}</span>{id === current.id && <Check size={15} aria-hidden="true" />}
          </MenuItem>
        ))}
      </Popover>
    </div>
  );
}
