import { useCallback, useEffect, useRef, useState } from 'react';
import { useUiStore } from '../stores/uiStore.js';

// Loads data for a screen. Keeps the last good data when a later refresh fails.
export function useResource(load, deps) {
  const [state, setState] = useState({ status: 'loading', data: null, error: null });
  const connection = useUiStore((s) => s.connection);
  const loader = useRef(load);
  loader.current = load;
  const turn = useRef(0);

  const reload = useCallback(async () => {
    const current = ++turn.current;
    setState((s) => (s.data ? s : { ...s, status: 'loading' }));
    try {
      const data = await loader.current();
      if (current === turn.current) setState({ status: 'ready', data, error: null });
    } catch (error) {
      if (current === turn.current) {
        // Never keep showing what we are no longer allowed to see.
        const gone = [401, 403, 404].includes(error.status);
        setState((s) => (s.data && !gone ? s : { status: 'error', data: null, error: error.message }));
      }
    }
  }, []);

  useEffect(() => {
    reload();
    return () => { turn.current += 1; };
    // Reconnecting also refreshes the screen.
  }, [...deps, connection === 'live']);

  const setData = (fn) => setState((s) => ({ ...s, data: fn(s.data) }));
  return { ...state, reload, setData };
}
