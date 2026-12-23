import { useCan } from '../lib/can.js';

export default function Can({ action, resource, fallback = null, children }) {
  return useCan(action, resource) ? children : fallback;
}
