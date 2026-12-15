import { AsyncLocalStorage } from 'node:async_hooks';

// Structured logs (Phase 21, agreed with Manish). One record per line:
//   { time, level, env, service, event, msg, requestId?, ...fields }
// JSON in production (for Render's log stream or any log drain), readable text in development.
// LOG_LEVEL (debug, info, warn, error, silent) and LOG_FORMAT (json, pretty) override the defaults
// (src/config/monitoring.js). Jest's setup (tests/setup/testEnv.js) passes only warnings and
// errors on to the console; a test that needs other records captures them (captureLogs).
//
// Never logged: passwords, tokens and their hashes, cookies, authorization headers, signatures,
// API keys, search queries, cursors, note or comment text, request bodies. Fields with such names
// are replaced by "[redacted]", and strings are scrubbed of JWTs, bearer tokens, signed URL
// parameters and invitation tokens in paths. Logging never throws: a record that cannot be
// written is dropped and counted.

export const SERVICE = 'syncspace-api';
export const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const REDACTED = '[redacted]';
const MAX_STRING = 1000;
const MAX_DEPTH = 5;

// Field names whose values are never logged, whatever they hold.
const SENSITIVE_KEY = /pass(word|phrase)?|secret|token|authorization|cookie|signature|api[_-]?key|credential|hash|^q$|query|cursor|^text$|^content$|^body$|^state$|^update$|^fields$|^url$|^upload$/i;

const scrubbers = [
  [/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]'], // JSON Web Tokens
  [/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, '$1 [redacted]'],
  [/([?&](?:signature|api_key|token|expires_at|cursor|q)=)[^&\s"']*/gi, '$1[redacted]'],
  [/(\/invites?\/)(?!:)[^/?#\s"']+/g, '$1<token>'], // a route template's ":token" stays
  [/(mongodb(?:\+srv)?:\/\/)[^\s"'@/]+@/gi, '$1[redacted]@'], // credentials in a connection string
  // Database errors quote the values involved (Phase 22 review): a duplicate key names the
  // person's email or other unique value, a failed cast repeats the raw input.
  [/(dup key: )\{[^}]*\}/g, '$1{ [redacted] }'],
  [/(Cast to \w+ failed for value )("(?:[^"\\]|\\.)*"|\S+)/g, '$1[redacted]'],
  // Email addresses anywhere; a masked one ("a***@team3.dev") is left as it is.
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[email]'],
];

/** `text` without credentials that may have slipped into it, and at most 1,000 characters. */
export function scrub(text) {
  let out = String(text);
  for (const [pattern, replacement] of scrubbers) out = out.replace(pattern, replacement);
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
}

/** An error as a log field: its name, a scrubbed message, code and status, and with `stack` its stack. */
export function errorField(error, { stack = false } = {}) {
  if (!(error instanceof Error)) return { name: typeof error, message: scrub(typeof error === 'string' ? error : JSON.stringify(error) ?? String(error)) };
  return {
    name: error.name,
    message: scrub(error.message),
    ...(error.code !== undefined && { code: typeof error.code === 'string' ? scrub(error.code) : error.code }),
    ...(Number.isInteger(error.status) && { status: error.status }),
    ...(stack && error.stack && { stack: scrub(error.stack).split('\n').slice(0, 12).join('\n') }),
  };
}

// A copy of `value` safe to log: sensitive fields redacted, strings scrubbed, errors described,
// depth and size bounded, cycles cut.
function clean(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return errorField(value);
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `[${value.length ?? value.byteLength} bytes]`;
  if (typeof value === 'object' && typeof value.toHexString === 'function') return value.toHexString(); // ObjectId
  if (typeof value !== 'object') return undefined;
  if (seen.has(value) || depth >= MAX_DEPTH) return '[…]';
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => clean(v, depth + 1, seen));
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, v]) => [key, SENSITIVE_KEY.test(key) ? REDACTED : clean(v, depth + 1, seen)]));
}

// ---------- context: the request ID (and similar) for everything logged while handling a request ----------

const context = new AsyncLocalStorage();
/** Runs `fn` with `fields` (such as { requestId }) added to every record logged inside it. */
export const withLogContext = (fields, fn) => context.run({ ...context.getStore(), ...fields }, fn);
export const logContext = () => context.getStore() ?? {};

// ---------- configuration and output ----------

const defaults = () => {
  const env = process.env.NODE_ENV || 'development';
  return {
    env,
    level: process.env.LOG_LEVEL || (env === 'development' ? 'debug' : 'info'),
    format: process.env.LOG_FORMAT || (env === 'production' ? 'json' : 'pretty'),
    sink: null,
  };
};
let settings = defaults();
let dropped = 0;

// A log collector that goes away (a closed pipe: EPIPE) makes stdout and stderr emit 'error',
// which would end the process if nothing listened. Logs are then lost, never the server.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => { dropped += 1; });
}

/** Changes the level, format, environment name or output (`sink(line, record)`). */
export function configureLogger(changes) { settings = { ...settings, ...changes }; }
/** Back to the defaults from the environment. */
export function resetLogger() { settings = defaults(); }
/** Records that could not be written since the process started. */
export const droppedLogs = () => dropped;
export const levelEnabled = (level) => LEVELS[level] >= LEVELS[settings.level];

function pretty(record) {
  const { time, level, env, service, event, msg, error, ...fields } = record;
  const extra = Object.entries(fields).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
  const head = `${time.slice(11, 23)} ${level.toUpperCase().padEnd(5)} ${msg ?? event}${extra ? `  ${extra}` : ''}`;
  if (!error) return head;
  return `${head}  error=${error.name}: ${error.message}${error.stack ? `\n${error.stack.split('\n').slice(1).join('\n')}` : ''}`;
}

function write(level, event, msg, fields) {
  if (!levelEnabled(level)) return;
  try {
    const record = {
      time: new Date().toISOString(), level, env: settings.env, service: SERVICE, event,
      ...(msg !== undefined && msg !== null && { msg: scrub(msg) }),
      ...clean(logContext()),
      ...clean(fields ?? {}),
    };
    // An error carries its stack in the log (never in a response).
    if (fields?.error instanceof Error) record.error = errorField(fields.error, { stack: level === 'error' });
    const line = settings.format === 'json' ? JSON.stringify(record) : pretty(record);
    if (settings.sink) settings.sink(line, record);
    else (LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout).write(`${line}\n`);
  } catch {
    dropped += 1; // logging must never break the work it describes
  }
}

/**
 * `logger.info(event, msg, fields)`: `event` is a stable dotted name (such as "http.request")
 * for searching and alerting, `msg` a sentence for people, `fields` safe context (ids, counts,
 * durations, `error`).
 */
export const logger = {
  debug: (event, msg, fields) => write('debug', event, msg, fields),
  info: (event, msg, fields) => write('info', event, msg, fields),
  warn: (event, msg, fields) => write('warn', event, msg, fields),
  error: (event, msg, fields) => write('error', event, msg, fields),
};

/**
 * Tests: records everything at `level` and above until `stop()`, also passing each line and its
 * record to `onLine(line, record)`. Returns `{ records, lines, text(), stop() }`.
 */
export function captureLogs({ level = 'debug', format = 'json', onLine } = {}) {
  const records = [];
  const lines = [];
  const before = settings;
  configureLogger({ level, format, sink: (line, record) => { lines.push(line); records.push(record); onLine?.(line, record); } });
  return { records, lines, text: () => lines.join('\n'), stop: () => { settings = before; } };
}
