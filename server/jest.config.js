export default {
  testEnvironment: 'node',

  // Node runs the ES modules directly, so no Babel transform is needed.
  transform: {},

  testMatch: ['<rootDir>/tests/**/*.test.js'],
  setupFiles: ['<rootDir>/tests/setup/testEnv.js'],

  // Include untested files so the report does not overstate coverage.
  collectCoverageFrom: ['src/**/*.js'],
  coverageDirectory: 'coverage',
};
