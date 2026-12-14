import { NOTIFICATION_TYPES } from '../models/constants.js';

export const PREFERENCE_CHANNELS = ['inApp', 'email'];

/**
 * The body of PUT /api/notifications/preferences, read exactly as the frontend's mock reads it
 * (client/src/mocks/handlers/workspaces.js): every one of the five types gets both channels, each
 * the JavaScript truthiness of what was sent. A missing type or channel is therefore false, and
 * any other key is ignored. Nothing is refused, so this never throws.
 */
export function readPreferences(body) {
  return Object.fromEntries(NOTIFICATION_TYPES.map((type) => [
    type,
    Object.fromEntries(PREFERENCE_CHANNELS.map((channel) => [channel, Boolean(body?.[type]?.[channel])])),
  ]));
}
