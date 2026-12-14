import { readAuthConfig } from '../../config/auth.js';
import { LoginAttempt } from '../../models/index.js';

// Counted per email address, whether or not it has an account, so the lock itself does not
// reveal which addresses exist. The IP rate limit on the route covers guessing many emails.
export async function lockedForSeconds(email, now = new Date()) {
  const attempt = await LoginAttempt.findOne({ email });
  return attempt?.isLocked(now) ? Math.ceil((attempt.lockedUntil - now) / 1000) : 0;
}

export async function recordFailure(email, now = new Date()) {
  const { maxFailures, windowMs, lockMs } = readAuthConfig().lockout;
  const attempt = await LoginAttempt.findOneAndUpdate(
    { email },
    { $inc: { failures: 1 }, $setOnInsert: { expiresAt: new Date(now.getTime() + windowMs) } },
    { upsert: true, returnDocument: 'after' },
  );
  if (attempt.failures >= maxFailures) {
    const lockedUntil = new Date(now.getTime() + lockMs);
    await LoginAttempt.updateOne({ _id: attempt._id }, { failures: 0, lockedUntil, expiresAt: lockedUntil });
    return Math.ceil(lockMs / 1000);
  }
  return 0;
}

export const clearFailures = (email) => LoginAttempt.deleteOne({ email });
