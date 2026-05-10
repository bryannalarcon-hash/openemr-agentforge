/**
 * W2 — Q12 Slice 4 — OAuth PKCE flow shape.
 *
 * The OAuth round-trip needs a registered public client at
 * /oauth2/default/registration + an admin-enabled approval, which is a
 * one-time manual setup. This smoke does NOT require the round-trip
 * to complete — it pins the SPA-side behavior that is verifiable
 * without network reach to the OAuth provider:
 *
 *   1. The auth/callback route surfaces OpenEMR's `?error=` query
 *      params in a user-readable alert.
 *   2. The callback rejects a `?code=` arrival when no PKCE state was
 *      previously stored in sessionStorage (state-mismatch refusal —
 *      basic CSRF defense).
 *   3. PKCE primitives (random verifier, S256 challenge, base64url
 *      encoding) are exercised by Vitest unit-equivalents on the SPA
 *      side; here we only assert the callback's user-visible
 *      behavior under both the success-with-error-params path and
 *      the missing-state path.
 *
 * The end-to-end OAuth round-trip lives in the e2e smoke once a
 * public client is registered.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-oauth.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect } from '@playwright/test';

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';

test('Q12 Slice 4: callback page surfaces OpenEMR error params', async ({ page }) => {
    await page.goto(
        `${SPA_BASE_PATH}/auth/callback/?error=access_denied&error_description=user%20refused`,
    );
    // The callback's `<main role="alert">` carries the failure UI.
    // Filter to that one (Next.js mounts a route-announcer with
    // role=alert too; without a filter Playwright strict mode would
    // fail).
    const alert = page.getByRole('alert').filter({ hasText: 'Sign-in failed' });
    await expect(alert).toBeVisible({ timeout: 5_000 });
    await expect(alert).toContainText(/access_denied/);
    await expect(alert).toContainText(/user refused/i);
});

test('Q12 Slice 4: callback rejects code without prior PKCE state', async ({ page }) => {
    // No prior startLogin() ran, so sessionStorage has no verifier or
    // state — the callback must refuse to exchange the code.
    await page.goto(`${SPA_BASE_PATH}/auth/callback/?code=fake&state=zzz`);
    const alert = page.getByRole('alert').filter({ hasText: 'Sign-in failed' });
    await expect(alert).toBeVisible({ timeout: 5_000 });
    await expect(alert).toContainText(
        /state mismatch|missing PKCE verifier|missing.*code/i,
    );
});

test('Q12 Slice 4: callback page is reachable as a static export', async ({ page }) => {
    // The OAuth flow's redirect_uri is the static-exported callback
    // path — assert it resolves without a 404 even with no params.
    // Without ?code= or ?error=, completeLogin throws "missing ?code="
    // which the page renders as the same alert UI.
    const res = await page.goto(`${SPA_BASE_PATH}/auth/callback/`);
    expect(res?.status()).toBe(200);
    const alert = page.getByRole('alert').filter({ hasText: 'Sign-in failed' });
    await expect(alert).toBeVisible({ timeout: 5_000 });
    await expect(alert).toContainText(/missing.*code/i);
});
