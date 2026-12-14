import { createHash, randomBytes } from 'node:crypto';

// Tokens sent by email or kept in cookies are stored only as SHA-256 hashes, so a copy of
// the database cannot be used to sign in or accept an invitation.
export const createToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token) => createHash('sha256').update(token).digest('hex');
