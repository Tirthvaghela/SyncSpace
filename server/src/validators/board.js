import { BOARD_TEMPLATES, isBoardTemplate } from '../services/boardTemplates.js';
import { HttpError } from '../utils/httpError.js';

// The same limit as the board forms (onboarding and the New board dialog) and the Board model.
export const MAX_BOARD_NAME_LENGTH = 80;

const fail = (message) => { throw new HttpError(400, message); };
const TEMPLATE_NAMES = Object.keys(BOARD_TEMPLATES).join(', ');

/** The body of POST /api/boards, `{ name, template }`, checked and normalized. Other fields are ignored. */
export function readNewBoard(body) {
  if (body?.name === undefined || body?.name === null) fail('Name your board.');
  if (typeof body.name !== 'string') fail('Check the form and try again.');
  const name = body.name.trim().replace(/\s+/g, ' ');
  if (!name) fail('Name your board.');
  if (name.length > MAX_BOARD_NAME_LENGTH) fail(`Use up to ${MAX_BOARD_NAME_LENGTH} characters for the board name.`);
  if (/[\u0000-\u001f\u007f]/.test(name)) fail('Use letters, numbers and punctuation in the board name.');
  // Never defaulted or substituted: an unknown template is refused.
  if (!isBoardTemplate(body.template)) fail(`Pick a template: ${TEMPLATE_NAMES}.`);
  return { name, template: body.template };
}

/**
 * The body of POST /api/boards/:id/template, `{ template }` (the empty board's "Use sprint
 * template" button). Only that field is accepted; an unknown template is refused, as in the mock.
 */
export function readTemplateChoice(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) fail('Check the form and try again.');
  const unknown = Object.keys(body).find((key) => key !== 'template');
  if (unknown !== undefined) fail(`Unsupported field: ${unknown.slice(0, 40)}.`);
  if (!isBoardTemplate(body.template)) fail('Unknown template.');
  return { template: body.template };
}
