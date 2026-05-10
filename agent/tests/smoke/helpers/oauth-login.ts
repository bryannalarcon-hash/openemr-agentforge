/**
 * Drive the SPA's OAuth2 PKCE flow against the live OpenEMR.
 *
 * The Modern Dashboard SPA bounces unauthenticated users through:
 *
 *   1. SPA root → SPA's `startLogin()` redirects to
 *      https://localhost:9300/oauth2/default/authorize?...
 *   2. OpenEMR has no session → redirects to
 *      https://localhost:9300/oauth2/default/provider/login
 *   3. User submits username/password with the `api` user_role button
 *   4. → /oauth2/default/scope-authorize-confirm consent screen
 *   5. User clicks "Authorize" → SPA `/auth/callback/?code=...`
 *   6. SPA exchanges code → has token → `router.replace(returnTo)`
 *
 * The browser must accept OpenEMR's self-signed cert on :9300; the
 * Playwright config sets `ignoreHTTPSErrors: true`.
 *
 * @package   AgentForge
 */
import { type Page, expect } from '@playwright/test';

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';
const TEST_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const TEST_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';

export interface OauthLoginOptions {
    /** Override the deep-link target — e.g. `/patient/?id=<uuid>`. */
    readonly path?: string;
}

/**
 * Navigate the SPA, drive the full OAuth round-trip, and return when
 * the SPA has landed on the requested path with a valid access token
 * in memory. The caller then waits on whatever in-app element it
 * needs (picker table, patient header, etc.).
 */
export async function oauthLogin(page: Page, opts: OauthLoginOptions = {}): Promise<void> {
    const target = opts.path ?? '/';
    const url = `http://localhost:8300${SPA_BASE_PATH}${target === '/' ? '/' : target}`;
    await page.goto(url);
    // The SPA either already has a fresh token (subsequent navigations
    // in the same context) or starts the OAuth dance. We probe both.
    await Promise.race([
        page.waitForURL(/oauth2\/default\/provider\/login/, { timeout: 15_000 }),
        // If the SPA already has a refresh token, it skips startLogin.
        page.locator('[data-testid="picker-table"], [data-testid="patient-header"]').first().waitFor({ timeout: 15_000 }),
    ]).catch(() => {/* one of them will fire; we tolerate the other timing out */});
    if (page.url().includes('/oauth2/default/provider/login')) {
        await page.fill('input[name="username"]', TEST_USER);
        await page.fill('input[name="password"]', TEST_PASS);
        await page.click('button[type="submit"][value="api"]');
        await page.waitForURL(/scope-authorize-confirm/, { timeout: 15_000 });
        await page.click('button[type="submit"]:has-text("Authorize")');
        // After the click, the browser hops:
        //   provider → /auth/callback/?code=… → SPA root or deep link
        // Wait for the SPA basePath to land — either picker (root) or
        // the patient page (deep link), depending on returnTo.
        await page.waitForURL((u) => {
            const s = u.toString();
            return s.includes(SPA_BASE_PATH) && !s.includes('/auth/callback');
        }, { timeout: 20_000 });
    }
}

/** Convenience: ensure we're on the picker (loaded + populated). */
export async function expectPickerLoaded(page: Page): Promise<void> {
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="picker-row"]').first()).toBeVisible({ timeout: 10_000 });
}
