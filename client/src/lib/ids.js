// crypto.randomUUID only exists on HTTPS and localhost; getRandomValues works everywhere.
export function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] % 16) + 64;
  bytes[8] = (bytes[8] % 64) + 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
export const newId = (prefix = 'id') => `${prefix}_${uuid()}`;

// Mutation ids issued by this tab, so it can ignore its own socket echo.
const issued = new Set();
export function newMutationId() {
  const id = newId('m');
  issued.add(id);
  return id;
}
export const isOwnMutation = (id) => issued.has(id);
