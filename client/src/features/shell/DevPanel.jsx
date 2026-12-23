import { ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cx } from '../../components/ui/index.jsx';
import { setMockConnection } from '../../mocks/broadcast.js';
import { useMockControl } from '../../mocks/control.js';
import { resetDb } from '../../mocks/db.js';
import { conflict, sendPresence, startSimulator, teammateMove } from '../../mocks/simulator.js';
import { refreshRole } from '../../services/realtime/connection.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useUiStore } from '../../stores/uiStore.js';

// Development builds only: AppShell imports this file behind import.meta.env.DEV.
function Segments({ label, value, options, onChange }) {
  return (
    <fieldset className="flex flex-col gap-1">
      <legend className="pb-1 text-panel-muted">{label}</legend>
      <div className="flex gap-0.5 rounded-full bg-panel2 p-[3px]">
        {options.map(([id, text]) => (
          <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)} className={cx('h-7 flex-1 rounded-full font-semibold', value === id ? 'bg-accent text-on-accent' : 'text-on-panel')}>{text}</button>
        ))}
      </div>
    </fieldset>
  );
}
const Action = ({ className, ...props }) => <button type="button" {...props} className={cx('h-[34px] flex-1 rounded-full bg-panel2 font-semibold text-on-panel', className)} />;

export default function DevPanel() {
  const [open, setOpen] = useState(false);
  const { latency, rejectNext, role, auto } = useMockControl();
  const connection = useUiStore((s) => s.connection);

  useEffect(() => {
    if (connection === 'live') sendPresence();
  }, [connection]);
  useEffect(() => startSimulator(() => {
    const { dragging, openCardId, selecting } = useBoardStore.getState();
    return dragging || openCardId || selecting || useUiStore.getState().paletteOpen;
  }), []);

  const setRole = (next) => {
    useMockControl.setState({ role: next });
    sessionStorage.setItem('syncspace.mock.role', next);
    refreshRole().catch(() => {});
  };
  const toggleAuto = () => {
    useMockControl.setState({ auto: !auto });
    localStorage.setItem('syncspace.mock.auto', auto ? 'off' : 'on');
  };

  return (
    <aside aria-label="Developer panel" className={cx('fixed bottom-24 left-3 z-[44] overflow-hidden rounded-[22px] bg-panel text-xs text-on-panel shadow-drag lg:bottom-5 lg:left-[104px]', open ? 'w-[260px]' : 'w-[230px]')}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex h-10 w-full items-center gap-2 px-4 font-mono text-[10.5px] font-semibold tracking-wider text-accent">
        <span className="size-[7px] rounded-full bg-accent" />DEV ONLY · MOCK MODE<ChevronDown size={14} className="ml-auto" aria-hidden="true" />
      </button>
      {open && (
        <div className="flex flex-col gap-2.5 px-3.5 pb-3.5">
          <Segments label="Role" value={role} onChange={setRole} options={[['owner', 'Owner'], ['member', 'Member'], ['viewer', 'Viewer']]} />
          <Segments label="Connection" value={connection} onChange={setMockConnection} options={[['live', 'Live'], ['reconnecting', 'Recon.'], ['offline', 'Offline']]} />
          <Segments label="Latency" value={latency} onChange={(value) => useMockControl.setState({ latency: value })} options={[[0, '0ms'], [300, '300ms'], [1200, '1.2s']]} />
          <button type="button" aria-pressed={rejectNext} onClick={() => useMockControl.setState({ rejectNext: !rejectNext })} className={cx('h-[34px] rounded-full font-semibold', rejectNext ? 'bg-panel-danger text-on-accent' : 'bg-panel2')}>Reject next move</button>
          <div className="flex gap-1.5"><Action onClick={teammateMove}>Teammate move</Action><Action onClick={() => conflict(useBoardStore.getState().openCardId)}>Conflict</Action></div>
          <div className="flex gap-1.5"><Action aria-pressed={auto} onClick={toggleAuto}>Auto teammates: {auto ? 'on' : 'off'}</Action></div>
          <div className="flex gap-1.5"><Action onClick={resetDb}>Reset mock data</Action></div>
        </div>
      )}
    </aside>
  );
}
