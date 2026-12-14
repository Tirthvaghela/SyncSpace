// The guard for browser checks against a disposable database (startScratchServer.js). Only the
// one approved scratch database is accepted; anything else, including a missing or unreadable
// connection string, is refused before anything connects. Error messages never contain the
// connection string, because it usually holds a password.

export const SCRATCH_DATABASE = 'syncspace-presence-scratch';
export const SCRATCH_URI_VARIABLE = 'SCRATCH_MONGODB_URI';

const SCHEMES = ['mongodb:', 'mongodb+srv:'];
// Only used to explain a refusal; the approved name is the only one ever accepted.
const KNOWN = [
  [/(^|[-_.])(dev|development|local)([-_.]|$)/i, 'a development database'],
  [/(^|[-_.])(prod|production|live|main)([-_.]|$)/i, 'a production database'],
  [/(^|[-_.])(staging|stage|preprod|uat)([-_.]|$)/i, 'a staging database'],
];

export class ScratchGuardError extends Error {}

/**
 * Checks a MongoDB connection string and returns { name } when its database is the approved
 * scratch database. Throws ScratchGuardError otherwise, without repeating the string.
 */
export function approveScratchDatabase(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ScratchGuardError(`${SCRATCH_URI_VARIABLE} is not set`);
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ScratchGuardError(`${SCRATCH_URI_VARIABLE} is not a valid MongoDB connection string`);
  }
  if (!SCHEMES.includes(url.protocol) || !url.hostname) {
    throw new ScratchGuardError(`${SCRATCH_URI_VARIABLE} must start with mongodb:// or mongodb+srv:// and name a host`);
  }
  let name;
  try {
    name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    throw new ScratchGuardError(`${SCRATCH_URI_VARIABLE} has a database name that cannot be read`);
  }
  // Without a name, MongoDB would pick one itself ("test" or the authentication database).
  if (!name) throw new ScratchGuardError(`${SCRATCH_URI_VARIABLE} names no database`);
  if (name !== SCRATCH_DATABASE) {
    const known = KNOWN.find(([pattern]) => pattern.test(name));
    const reason = known ? `is ${known[1]}` : 'is not the approved scratch database';
    throw new ScratchGuardError(`database "${name}" ${reason}; only "${SCRATCH_DATABASE}" is allowed`);
  }
  return { name };
}

/** Checks the database a Mongoose connection actually opened, after connecting. */
export function checkConnectedDatabase(connection) {
  if (connection?.name !== SCRATCH_DATABASE) {
    throw new ScratchGuardError(`connected to "${connection?.name}", not "${SCRATCH_DATABASE}"`);
  }
  return connection.name;
}
