import argon2 from 'argon2';

const OPTIONS = { type: argon2.argon2id }; // library defaults: 64 MiB memory, 3 passes

export const hashPassword = (password) => argon2.hash(password, OPTIONS);

// Compared against a real hash even when the account does not exist, so the time taken
// does not reveal which email addresses have accounts.
let decoy = null;
export async function verifyPassword(hash, password) {
  if (!hash) {
    decoy ??= hashPassword('decoy-password-for-timing-1');
    await argon2.verify(await decoy, password);
    return false;
  }
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}
