import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolveBuildConfig } from './buildConfig.js';

// The backend only accepts requests from CLIENT_URL, so dev and preview share one
// fixed port and fail if it is taken instead of silently moving to another one.
const CLIENT_PORT = 5173;

export default defineConfig(({ command, mode, isPreview }) => {
  const { useMocks } = resolveBuildConfig({ command, mode, isPreview, env: loadEnv(mode, import.meta.dirname) });
  return {
    plugins: [react(), tailwindcss()],
    // A compile-time constant, so the bundler drops src/mocks from real builds.
    define: { __USE_MOCKS__: JSON.stringify(useMocks) },
    server: { port: CLIENT_PORT, strictPort: true },
    preview: { port: CLIENT_PORT, strictPort: true },
  };
});
