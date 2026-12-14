export default {
  testEnvironment: 'node',

  // Node runs the ES modules directly, so no Babel transform is needed.
  transform: {},

  testMatch: ['<rootDir>/tests/**/*.test.js'],
  setupFiles: ['<rootDir>/tests/setup/testEnv.js'],

  // Every test file starts its own in-memory MongoDB, and the auth tests run Argon2id with
  // 64 MiB per password check. With one worker per CPU (11 on a 12-thread laptop with 8 GB),
  // memory runs out and suites time out at random. Measured on that machine: 11 workers took
  // 80 to 529 s with failures; 4 workers took 106 s with none, so 4 is no slower.
  maxWorkers: 4,

  // Include untested files so the report does not overstate coverage.
  collectCoverageFrom: ['src/**/*.js'],
  coverageDirectory: 'coverage',
};
