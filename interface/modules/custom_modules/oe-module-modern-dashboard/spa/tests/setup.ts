/**
 * Vitest test setup — runs once per test file before any test code.
 *
 * - Wires `@testing-library/jest-dom` so `toBeInTheDocument()` etc.
 *   are available on the standard `expect` chain.
 * - Resets RTL between tests (auto-cleanup is on by default in v16).
 *
 * @package   ModernDashboard
 */
import '@testing-library/jest-dom/vitest';
import { vi, afterEach } from 'vitest';

// Force the dev-token branch in `lib/get-token.ts` for the test run —
// the OAuth branch would call `window.location.assign(...)` when no
// token is cached, which jsdom blocks (and which would not return a
// usable token regardless). The fetch mock in `render-with-query`
// supplies a canned `/dev/fhir-token` response.
process.env['NEXT_PUBLIC_DASHBOARD_AUTH_MODE'] = 'dev';
process.env['NEXT_PUBLIC_AGENT_BASE_URL'] = 'http://localhost:3000';

afterEach(() => {
    vi.restoreAllMocks();
});
