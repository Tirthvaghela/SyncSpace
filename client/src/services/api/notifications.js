import { request } from './http.js';

export const notificationsApi = {
  list: () => request('get', '/notifications'),
  setRead: (id, read) => request('patch', `/notifications/${id}`, { read }),
  readAll: () => request('post', '/notifications/read-all'),
  preferences: () => request('get', '/notifications/preferences'),
  savePreferences: (body) => request('put', '/notifications/preferences', body),
};
