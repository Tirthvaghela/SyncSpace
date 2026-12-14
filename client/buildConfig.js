const isHttpUrl = (value) => {
  try { return ['http:', 'https:'].includes(new URL(value).protocol); } catch { return false; }
};

// Decides between the mock and the real API, and refuses settings that would fail later.
// - `npm run dev`: mocks, unless VITE_USE_MOCKS=false.
// - any build: the real API, whatever VITE_USE_MOCKS says, except `--mode mock`.
export function resolveBuildConfig({ command, mode, isPreview = false, env }) {
  const requested = env.VITE_USE_MOCKS;
  if (requested && !['true', 'false'].includes(requested)) {
    throw new Error(`VITE_USE_MOCKS must be "true" or "false", not "${requested}".`);
  }
  const useMocks = mode === 'mock' || (command === 'serve' && requested !== 'false');

  // `vite preview` only serves files that were already built.
  if (!useMocks && !isPreview) {
    const invalid = ['VITE_API_URL', 'VITE_SOCKET_URL'].filter((name) => !isHttpUrl(env[name]));
    if (invalid.length) {
      throw new Error(`${invalid.join(' and ')} must be set to an http(s) URL when the real API is used. See client/.env.example.`);
    }
  }
  return { useMocks };
}
