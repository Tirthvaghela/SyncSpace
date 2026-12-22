import { defineConfig } from 'cypress';

// Needs `npm run dev` running in another terminal, in mock mode.
export default defineConfig({
  e2e: {
    baseUrl: 'http://localhost:5173',
    specPattern: '../tests/e2e/**/*.cy.js',
    supportFile: false,
    viewportWidth: 1440,
    viewportHeight: 900,
    screenshotOnRunFailure: false,
  },
});
