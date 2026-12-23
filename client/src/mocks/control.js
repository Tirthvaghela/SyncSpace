import { create } from 'zustand';

// Knobs for the dev panel and tests. Nothing else outside src/mocks reads these.
export const useMockControl = create(() => ({
  latency: 300,
  offline: false,
  rejectNext: false,
  role: sessionStorage.getItem('syncspace.mock.role'),
  auto: localStorage.getItem('syncspace.mock.auto') !== 'off',
  // Tests only:
  joinLatency: null, // delay of the board:join acknowledgement
  ignoreJoin: false, // never acknowledge board:join
  loseResponse: false, // process the next write, then lose its response
  emailDelivery: null, // 'fail': every email fails for certain, as a provider refusing it (handlers/auth.js)
  redis: null, // the Redis state the monitoring answer reports, as the server's redisState() (handlers/workspaces.js)
}));
