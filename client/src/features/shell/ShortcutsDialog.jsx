import { Dialog } from '../../components/ui/index.jsx';
import { useUiStore } from '../../stores/uiStore.js';
import { SHORTCUT_GROUPS } from './shortcuts.js';

// The keyboard shortcuts list: "?" anywhere (not while typing), or "Keyboard shortcuts" in the
// command palette. Everything it lists is in shortcuts.js.
function Keys({ keys, join }) {
  return (
    <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
      {keys.map((key, i) => (
        <span key={key} className="flex items-center gap-1">
          {i > 0 && join && <span className="text-[11px] text-muted">{join}</span>}
          <kbd className="inline-flex min-w-7 justify-center rounded-md border border-line bg-sunken px-1.5 py-0.5 font-mono text-[12px] font-semibold text-ink">{key}</kbd>
        </span>
      ))}
    </span>
  );
}

export default function ShortcutsDialog() {
  const setShortcuts = useUiStore((s) => s.setShortcuts);
  return (
    <Dialog title="Shortcuts" wide onClose={() => setShortcuts(false)}>
      <p className="mb-5 text-muted">Single keys work when you aren't typing in a field.</p>
      <div className="grid gap-x-8 gap-y-6 sm:grid-cols-2">
        {SHORTCUT_GROUPS.map(([group, items]) => (
          <section key={group} aria-label={group}>
            <h3 className="mb-2 font-bold">{group}</h3>
            <dl className="flex flex-col gap-1.5">
              {items.map((item) => (
                <div key={`${item.keys.join(' ')}:${item.label}`} className="flex items-center justify-between gap-3 text-[13.5px]">
                  <dt className="text-text2">{item.label}</dt>
                  <dd className="m-0"><Keys keys={item.keys} join={item.join} /></dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
