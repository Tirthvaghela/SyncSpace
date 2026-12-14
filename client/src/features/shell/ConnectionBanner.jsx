import { WifiOff } from 'lucide-react';
import { Button, Spinner } from '../../components/ui/index.jsx';
import { reconnectNow } from '../../services/realtime/connection.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useUiStore } from '../../stores/uiStore.js';

export default function ConnectionBanner() {
  const connection = useUiStore((s) => s.connection);
  const queued = useBoardStore((s) => s.queued);
  if (connection === 'reconnecting') {
    return <div role="status" className="mx-2 mb-3.5 flex items-center gap-3 rounded-panel bg-recon px-[18px] py-3 text-[13.5px] text-on-recon"><Spinner />Reconnecting. Rejoining the board and refetching; your edits are kept.</div>;
  }
  if (connection !== 'offline') return null;
  return (
    <div role="status" className="mx-2 mb-3.5 flex items-center gap-3 rounded-panel bg-panel2 py-2.5 pr-2.5 pl-[18px] text-[13.5px] text-on-panel">
      <WifiOff size={16} className="shrink-0 text-accent" aria-hidden="true" />
      <span className="flex-1"><b>You're offline.</b> {queued ? `${queued} change${queued > 1 ? 's' : ''} queued. They'll sync when you reconnect.` : 'Changes you make are queued and sync when you reconnect.'}</span>
      <Button variant="accent" size="sm" onClick={reconnectNow}>Try again</Button>
    </div>
  );
}
