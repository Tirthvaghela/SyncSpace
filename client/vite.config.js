import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// The backend only accepts requests from CLIENT_URL, so dev and preview share one
// fixed port and fail if it is taken instead of silently moving to another one.
const CLIENT_PORT = 5173;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: CLIENT_PORT, strictPort: true },
  preview: { port: CLIENT_PORT, strictPort: true },
});
