/**
 * Cypress configuration for oe-module-clinical-copilot.
 *
 * The test suite runs against the static panel.html served by a local dev
 * server (e.g. `npx serve public/ -p 5173`) with the MockOrchestratorAPI
 * running on port 3000.
 *
 * Tests that require a live OpenEMR Docker container (e.g. the ACL-deny test
 * that needs smart-launch.php to run) are marked with:
 *
 *   cy.skip('Requires OpenEMR Docker — see README')
 *
 * and will be automatically skipped in environments without OpenEMR.
 *
 * @type {import('cypress').defineConfig}
 */

import { defineConfig } from 'cypress';

export default defineConfig({
  e2e: {
    /**
     * The panel.html is served by:
     *   npx serve public/ -p 5173
     * or an equivalent static dev server.
     */
    baseUrl: 'http://localhost:5173',

    specPattern: 'tests/cypress/**/*.cy.js',

    supportFile: false,

    /**
     * Video is disabled by default to keep CI artefacts small.
     * Set CYPRESS_VIDEO=true to enable.
     */
    video: false,

    /**
     * Keep screenshots on failure for debugging.
     */
    screenshotOnRunFailure: true,

    /**
     * Viewport mirrors the OpenEMR right-rail panel frame (400 × 420px).
     */
    viewportWidth:  420,
    viewportHeight: 480,

    /**
     * Timeout for page loads and network requests.
     * The 200ms TTFT test requires a fast response; the 400ms delay test
     * should complete well within 10s.
     */
    defaultCommandTimeout: 10000,
    requestTimeout: 10000,
    responseTimeout: 10000,

    env: {
      /**
       * Base URL of the agent service / MockOrchestratorAPI.
       * Override via CYPRESS_API_URL environment variable.
       */
      API_URL: 'http://localhost:3000',
    },
  },
});
