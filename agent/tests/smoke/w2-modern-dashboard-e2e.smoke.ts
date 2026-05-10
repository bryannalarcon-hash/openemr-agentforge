/**
 * W2 — Q12 Slice 10 — full demo path automated against real OAuth.
 *
 *   1. Open the SPA → SPA bounces through OAuth → picker renders.
 *   2. Pick a patient → /patient/?id=<uuid> mounts header + 6 cards.
 *   3. Each card is collapsed by default with a count + preview;
 *      expand toggles the row list.
 *   4. The Ask-Co-Pilot button is mounted because we threaded
 *      `?openemr_pid=` into the URL via the picker's deep link.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-e2e.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

import { oauthLogin } from './helpers/oauth-login';

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';

async function pickFirstRowAndOpen(page: Page): Promise<{ id: string }> {
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });
    const firstRow = page.locator('[data-testid="picker-row"]').first();
    await expect(firstRow).toBeVisible();
    const id = await firstRow.getAttribute('data-patient-id');
    expect(id).toBeTruthy();
    await firstRow.click();
    await expect(page).toHaveURL(new RegExp(`/patient/\\?id=${id}`), { timeout: 10_000 });
    return { id: id as string };
}

test('Q12 Slice 10: OAuth → picker → patient → cards (5-row preview + expand)', async ({ page }) => {
    test.setTimeout(180_000);
    await oauthLogin(page, { path: '/?openemr_pid=1' });
    const { id } = await pickFirstRowAndOpen(page);

    // Header mounts with patient data.
    await expect(page.locator('[data-testid="patient-header"]')).toBeVisible({ timeout: 30_000 });
    expect(await page.locator('[data-testid="patient-header"]').getAttribute('data-patient-id')).toBe(id);

    // Every card shell must mount.
    for (const stem of ['allergies', 'problems', 'meds', 'prescriptions', 'careteam', 'encounters']) {
        await expect(
            page.locator(`[data-testid="${stem}-card"]`),
            `${stem} card shell must mount`,
        ).toBeVisible({ timeout: 15_000 });
    }

    // Cards now show the first 5 rows by default (Q23 — was earlier
    // "0 rows + Expand button" before the user feedback). When a card
    // has > 5 entries, exercising the toggle must:
    //   - reveal all N rows
    //   - flip data-expanded to 'true'
    //   - collapse back to ≤5 on second click
    // We probe whichever card on the seed patient happens to overflow.
    let exercised = false;
    for (const stem of ['encounters', 'problems', 'meds', 'prescriptions', 'allergies', 'careteam']) {
        const toggle = page.locator(`[data-testid="${stem}-toggle"]`);
        if (await toggle.count() === 0) continue;
        const items = page.locator(`[data-testid="${stem}-item"]`);
        const collapsedCount = await items.count();
        expect(collapsedCount, `${stem} collapsed must show ≤5 rows`).toBeLessThanOrEqual(5);
        await toggle.click();
        await expect(page.locator(`[data-testid="${stem}-card"]`)).toHaveAttribute('data-expanded', 'true');
        const expandedCount = await items.count();
        expect(expandedCount, `${stem} expanded must show > 5 rows`).toBeGreaterThan(5);
        await toggle.click();
        await expect.poll(async () => items.count(), { timeout: 5_000 }).toBeLessThanOrEqual(5);
        exercised = true;
        break;
    }
    // If no card overflowed, the toggle path is just covered by the
    // unit ClinicalCard5Row tests — not a smoke failure.
    if (!exercised) console.log('[smoke] no overflow toggle exercised — seed patient has ≤5 rows everywhere');

    // openemr_pid threaded through the picker → Ask Co-Pilot mounts.
    await expect(page.locator('[data-testid="ask-copilot-button"]')).toBeVisible();
});

test('Q12 Slice 10: demographics button deep-links straight to /patient/?id=<uuid>', async ({ page }) => {
    test.setTimeout(120_000);
    // First log into OpenEMR proper (the demographics page lives in the
    // OpenEMR frame, not the SPA).
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', 'dr_chen');
    await page.fill('input[name="clearPass"]', 'pass');
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/\/main(\.php|_screen\.php|_info\.php)/, { timeout: 30_000 });

    // Set the active session pid via demographics?set_pid=N (seed pid 1).
    await page.goto('/interface/patient_file/summary/demographics.php?set_pid=1');
    // Find the modern-dashboard launcher anchor.
    const launcher = page.locator('.oe-modern-dashboard-launcher a').first();
    await expect(launcher).toBeVisible({ timeout: 15_000 });
    const href = await launcher.getAttribute('href');
    expect(href, 'launcher href must point at the SPA').toContain(SPA_BASE_PATH);
    // The href must include `/patient/?id=<uuid>` (deep-linked) NOT
    // `?openemr_pid=` alone (picker landing).
    expect(
        href,
        `demographics launcher must deep-link to /patient/?id=...; got ${href}`,
    ).toMatch(/\/patient\/\?id=[0-9a-f-]{36}/);
    expect(href, 'launcher must thread openemr_pid for the Ask-Co-Pilot button').toMatch(/openemr_pid=/);
});
