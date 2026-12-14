import { errorField, logContext, logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// The one place unexpected errors are reported (Phase 21, agreed with Manish): the Express error
// handler, the process's unhandled rejections and uncaught exceptions, and failed background
// work call reportError. Today a report is one "error.reported" log record, with the request ID
// and safe context, and a count in the metrics. A provider (Sentry or similar, once approved)
// plugs in with useErrorProvider and receives the same safe description, never the raw error
// object's other fields, request bodies or headers.
//
// Each error object is reported once, however many layers see it.

const reported = new WeakSet();
let provider = null;

/**
 * Sets the provider: `fn({ error: { name, message, stack, code, status }, context })`, called
 * after the log record. Its failures are logged and never thrown. null removes it.
 */
export function useErrorProvider(fn) { provider = fn; }

/**
 * Reports an unexpected `error` with safe `context` (ids, route, source); the request ID is
 * added from the log context. Resolves nothing; returns false when it was already reported.
 */
export function reportError(error, context = {}) {
  try {
    if (error !== null && typeof error === 'object') {
      if (reported.has(error)) return false;
      reported.add(error);
    }
    const description = errorField(error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'A non-error value was thrown'), { stack: true });
    const where = { ...logContext(), ...context };
    count('errors.reported');
    logger.error('error.reported', `Unexpected error: ${description.message}`, { ...context, error: error instanceof Error ? error : description });
    if (provider) {
      Promise.resolve()
        .then(() => provider({ error: description, context: where }))
        .catch((failure) => logger.warn('error.provider_failed', 'The error reporting provider failed', { error: failure }));
    }
    return true;
  } catch {
    return false; // reporting must never break the caller
  }
}
