// The project's own Vite config (client/vite.config.js), served against the REAL API for
// tests/e2e-real: port 5174, never the mocks. The API addresses come from the environment
// (VITE_API_URL, VITE_SOCKET_URL), set by run.mjs. Run from client/.
import base from '../../client/vite.config.js';

export default (env) => {
  const config = base(env);
  return {
    ...config,
    root: new URL('../../client/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    cacheDir: new URL('../../client/node_modules/.vite-e2e-real', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    server: { ...config.server, port: 5174, strictPort: true },
  };
};
