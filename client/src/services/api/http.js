import axios from 'axios';
import { API_URL } from '../../lib/config.js';
import { useUiStore } from '../../stores/uiStore.js';

// Any answer, even an error, means the server is reachable; only "no response" means it is not.
// Screens use this to tell "you're offline" from "the server said no" (see ScreenState).
const reached = (yes) => useUiStore.getState().setServerReachable(yes);

let accessToken = null; // memory only, never persisted
let expectedUserId = null; // who this tab is signed in as
let refreshing = null;
let onSignedOut = () => {};

export const getAccessToken = () => accessToken;
export const setExpectedUser = (id) => { expectedUserId = id; };
export const setAccessToken = (token) => { accessToken = token; };
export const setSignedOutHandler = (fn) => { onSignedOut = fn; };

export class ApiError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status; // 0 means the server could not be reached
    this.data = data;
  }
}

const http = axios.create({
  baseURL: __USE_MOCKS__ ? '' : API_URL,
  timeout: 15000,
  withCredentials: true,
  ...(__USE_MOCKS__ && { adapter: async (config) => (await import('../../mocks/adapter.js')).default(config) }),
});

http.interceptors.request.use((config) => {
  if (accessToken) config.headers.Authorization = `Bearer ${accessToken}`;
  return config;
});

// Concurrent 401s share one refresh request.
export function refreshSession() {
  refreshing ??= http
    .post('/auth/refresh', null, { skipRefresh: true })
    .then(({ data }) => {
      const session = data.data;
      // The refresh cookie belongs to the browser, so another tab may have replaced it.
      if (expectedUserId && session.user.id !== expectedUserId) {
        accessToken = null;
        onSignedOut({ someoneElse: true });
        throw new ApiError(401, 'You were signed out of this tab.', { someoneElse: true });
      }
      accessToken = session.accessToken;
      return session;
    })
    .finally(() => { refreshing = null; });
  return refreshing;
}

http.interceptors.response.use((response) => {
  reached(true);
  return response;
}, async (error) => {
  const { config, response } = error;
  if (!(error instanceof ApiError)) reached(Boolean(response));
  if (response?.status === 401 && !config.skipRefresh && !config.retried) {
    try {
      await refreshSession();
    } catch (refreshError) {
      if (refreshError.status === 401 && !refreshError.data?.someoneElse) {
        accessToken = null;
        onSignedOut({ someoneElse: false, idle: refreshError.data?.idle === true });
      }
      throw refreshError;
    }
    return http({ ...config, retried: true });
  }
  if (error instanceof ApiError) throw error;
  throw new ApiError(
    response?.status ?? 0,
    response?.data?.message ?? "Can't reach the server. Check your connection and try again.",
    response?.data?.data,
  );
});

export async function request(method, url, data, options) {
  const response = await http.request({ method, url, data, ...options });
  return response.data.data;
}

// A POST that outlives the page, sent while it closes ("pagehide"): `keepalive` lets the browser
// deliver it after the tab is gone. Best effort: no answer is read and nothing is retried, so use
// it only where the server copes without it. No cookie is sent.
export function sendOnExit(url, data) {
  if (__USE_MOCKS__) {
    http.post(url, data).catch(() => {});
    return;
  }
  fetch(`${API_URL}${url}`, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).catch(() => {});
}
