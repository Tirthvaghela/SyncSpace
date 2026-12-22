import { AxiosError, AxiosHeaders } from 'axios';
import { handle } from './server.js';
import { useMockControl } from './control.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function userFromToken(token) {
  const [, id, expires] = /^mock\.(.+)\.(\d+)$/.exec(token ?? '') ?? [];
  return Number(expires) > Date.now() ? id : null;
}

// Axios adapter that answers from the mock server instead of the network.
export default async function mockAdapter(config) {
  await wait(useMockControl.getState().latency);
  const unreachable = () => new AxiosError('Network Error', 'ERR_NETWORK', config);
  if (useMockControl.getState().offline) throw unreachable();

  const method = config.method.toUpperCase();
  const respond = (status, data) => ({ status, data, statusText: '', headers: {}, config });
  const body = typeof config.data === 'string' ? JSON.parse(config.data) : config.data;
  const token = AxiosHeaders.from(config.headers).get('Authorization')?.replace('Bearer ', '');
  let data;
  try {
    data = handle({ method, path: config.url, body, userId: userFromToken(token) });
  } catch (error) {
    if (!error.status) console.error(error);
    const response = respond(error.status ?? 500, { success: false, message: error.status ? error.message : 'Internal server error', data: error.data });
    throw new AxiosError(error.message, 'ERR_BAD_RESPONSE', config, null, response);
  }
  if (method !== 'GET' && useMockControl.getState().loseResponse) {
    useMockControl.setState({ loseResponse: false });
    throw unreachable();
  }
  return respond(200, { success: true, message: 'OK', data });
}
