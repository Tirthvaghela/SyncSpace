import { HttpError } from '../utils/httpError.js';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const TOKEN = /^[A-Za-z0-9_-]{20,200}$/;

const fail = (message) => { throw new HttpError(400, message); };
// A missing field gets that field's own message; a value of the wrong type (such as an
// object sent to try a database operator) gets a general one.
const text = (value, missing) => {
  if (value === undefined || value === null) fail(missing);
  return typeof value === 'string' ? value : fail('Check the form and try again.');
};

export function readEmail(value) {
  const email = text(value, 'Use a full address, like name@company.com').trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) fail('Use a full address, like name@company.com');
  return email;
}

// The same rules as the sign-up form: 10+ characters with a number or symbol.
export function readNewPassword(value) {
  const password = text(value, 'Use 10 to 256 characters, with a number or symbol.');
  if (password.length < 10 || password.length > 256 || !/[^A-Za-z\s]/.test(password)) {
    fail('Use 10 to 256 characters, with a number or symbol.');
  }
  return password;
}

// The User model keeps the first word as `firstName`, up to 40 characters, so a longer first
// word is refused here with a message rather than failing in the database (a 500). Used by
// sign-up and by profile changes alike.
export const MAX_FIRST_NAME = 40;
export function readName(value) {
  const name = text(value, 'Enter your name, up to 80 characters.').trim().replace(/\s+/g, ' ');
  if (!name || name.length > 80) fail('Enter your name, up to 80 characters.');
  if (name.split(' ')[0].length > MAX_FIRST_NAME) fail(`Use up to ${MAX_FIRST_NAME} characters for the first word of your name.`);
  return name;
}

// A body may carry only these fields; anything else is refused, as the other writes do.
function only(body, fields) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Check the form and try again.');
  if (Object.keys(body).some((key) => !fields.includes(key))) fail('Check the form and try again.');
}

/** PATCH /api/auth/me: `{ name }`. */
export function readProfileChange(body) {
  only(body, ['name']);
  return { name: readName(body.name) };
}

/** POST /api/auth/password: `{ currentPassword, newPassword }`. The new one follows the sign-up rules. */
export function readPasswordChange(body) {
  only(body, ['currentPassword', 'newPassword']);
  const current = body.currentPassword;
  if (typeof current !== 'string' || !current || current.length > 256) fail('Enter your current password.');
  return { currentPassword: current, newPassword: readNewPassword(body.newPassword) };
}

// Only shape is checked here; a malformed token is treated like an expired one.
export const isTokenShaped = (value) => typeof value === 'string' && TOKEN.test(value);

export function readLogin(body) {
  if (typeof body?.email !== 'string' || typeof body?.password !== 'string' || !body.password || body.password.length > 256) {
    fail('Enter your email and password.');
  }
  return { email: body.email.trim().toLowerCase(), password: body.password };
}
