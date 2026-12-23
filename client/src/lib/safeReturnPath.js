const FALLBACK = '/home';

// Only ever returns a path on this site. Browsers treat "//host" and "/\host" as another site.
export function safeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return FALLBACK;
  let decoded = value;
  try { decoded = decodeURIComponent(value); } catch { return FALLBACK; }
  if ([value, decoded].some((path) => /^\/{2}|[\\\u0000-\u001f]/.test(path))) return FALLBACK;
  return value;
}
