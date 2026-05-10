/**
 * W2 — Q12 Slice 5 — patient picker fetches Patient bundle, search
 * filters client-side, click navigates to the patient page.
 *
 * Drives the real OAuth PKCE flow (no dev-token relay): logs in via
 * /oauth2/default/provider/login, consents at scope-authorize-confirm,
 * lands on the picker via the SPA's /auth/callback round-trip.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-picker.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect } from '@playwright/test';

import { oauthLogin } from './helpers/oauth-login';

test('Q12 Slice 5: picker lists patients, search filters, click navigates', async ({ page }) => {
    test.setTimeout(120_000);
    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });

    const rows = page.locator('[data-testid="picker-row"]');
    await expect(rows.first()).toBeVisible();
    const initialCount = await rows.count();
    expect(initialCount, 'picker must render >= 1 patient row').toBeGreaterThan(0);

    // Pick a stable token from the first row's name to filter on.
    const firstRow = rows.first();
    const firstRowText = (await firstRow.innerText()).trim();
    const candidate = firstRowText.split(/\s+/)[0] ?? '';
    expect(candidate.length, `target row must have a name to filter on; row text=${firstRowText}`).toBeGreaterThan(1);
    const search = page.locator('[data-testid="picker-search"]');
    await search.fill(candidate);
    await expect.poll(async () => rows.count(), { timeout: 5_000 }).toBeGreaterThan(0);
    const filtered = await rows.count();
    expect(filtered).toBeLessThanOrEqual(initialCount);

    await search.fill('');
    await expect.poll(async () => rows.count(), { timeout: 5_000 }).toBe(initialCount);

    // Click the first row → land on /patient/?id=<uuid>.
    const targetId = await firstRow.getAttribute('data-patient-id');
    expect(targetId).toBeTruthy();
    await firstRow.click();
    await expect(page).toHaveURL(new RegExp(`/patient/\\?id=${targetId}`), { timeout: 10_000 });
});

test('Q12 Slice 5: openemr_pid handoff banner renders', async ({ page }) => {
    test.setTimeout(120_000);
    await oauthLogin(page, { path: '/?openemr_pid=42' });
    await expect(page.locator('[data-testid="picker-pid-banner"]')).toContainText(/pid=42/);
});
