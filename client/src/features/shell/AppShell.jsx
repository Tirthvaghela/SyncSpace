import { lazy, Suspense, useEffect, useRef } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { AppBackdrop } from '../../components/Backdrop.jsx';
import { useCan } from '../../lib/can.js';
import { setPlace } from '../../services/realtime/presence.js';
import { useBoardStore } from '../../stores/boardStore.js';
import { useUiStore } from '../../stores/uiStore.js';
import CommandPalette from './CommandPalette.jsx';
import { BottomBar, Rail } from './Rail.jsx';
import { handleShortcut, newCardList } from './shortcuts.js';
import ShortcutsDialog from './ShortcutsDialog.jsx';
import Toasts from './Toasts.jsx';

const DevPanel = import.meta.env.DEV && __USE_MOCKS__ ? lazy(() => import('./DevPanel.jsx')) : null;

export default function AppShell() {
  const { paletteOpen, setPalette, shortcutsOpen, setShortcuts } = useUiStore();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const canEdit = useCan('card:edit');
  // Read by the key handler, which is attached once.
  const live = useRef({ pathname, canEdit, navigate });
  live.current = { pathname, canEdit, navigate };

  useEffect(() => {
    const sequence = { goUntil: 0 };
    const actions = {
      openShortcuts: () => setShortcuts(true),
      openSearch: () => setPalette(true),
      navigate: (to) => live.current.navigate(to),
      // On a board, for someone who may edit it: open the new-card field, as the command palette does.
      newCard: () => {
        const { board, lists } = useBoardStore.getState();
        const list = board && live.current.canEdit && live.current.pathname.startsWith(`/b/${board.id}`) && newCardList(lists);
        if (!list) return false;
        live.current.navigate(`/b/${board.id}?view=board&add=${list.id}`);
        return true;
      },
    };
    const onKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette(!useUiStore.getState().paletteOpen);
        return;
      }
      handleShortcut(e, sequence, actions);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setPalette, setShortcuts]);

  // Boards report their own place, down to the open card.
  useEffect(() => { if (!pathname.startsWith('/b/')) setPlace({ boardId: null, cardId: null, location: 'Online' }); }, [pathname]);

  return (
    <div className="relative isolate flex h-dvh gap-4 overflow-hidden p-4 pb-0 max-sm:px-3 lg:pb-4">
      <AppBackdrop />
      <Rail />
      <div className="flex min-w-0 flex-1 flex-col"><Outlet /></div>
      <BottomBar />
      {paletteOpen && <CommandPalette />}
      {shortcutsOpen && <ShortcutsDialog />}
      <Toasts />
      {DevPanel && <Suspense fallback={null}><DevPanel /></Suspense>}
    </div>
  );
}
