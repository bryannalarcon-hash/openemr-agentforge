/**
 * Vitest config for the Modern Dashboard SPA component tests.
 *
 * Test environment: jsdom — RTL needs a DOM so component renders
 * exercise real React reconciliation. Each test file imports
 * `tests/setup.ts` for `@testing-library/jest-dom` matchers + a
 * stable `crypto`, `fetch`, and `sessionStorage` shim.
 *
 * @package   ModernDashboard
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'jsdom',
        globals: true,
        setupFiles: ['./tests/setup.ts'],
        include: ['tests/**/*.test.{ts,tsx}'],
        css: false,
    },
});
