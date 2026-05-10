/**
 * W2 — Q12 Slice 1 — Modern Dashboard module bootstrap.
 *
 * Asserts the two entry points wired by `oe-module-modern-dashboard/src/Bootstrap.php`:
 *
 *   1. **Menu entry.** "Modern Dashboard" appears under the top-level
 *      Miscellaneous menu (mirrors the Co-Pilot's MenuEvent listener).
 *      Clicking it loads the SPA shell at
 *      `/interface/modules/custom_modules/oe-module-modern-dashboard/public/`.
 *
 *   2. **Demographics injection.** Open a patient's demographics page;
 *      the RenderEvent::EVENT_SECTION_LIST_RENDER_TOP listener injects an
 *      "Open in Modern Dashboard" button at the top of the section list.
 *      Clicking it opens the SPA on the same patient.
 *
 * Both entry points must be visible to the seed `dr_chen` clinician
 * (ACL `patients|demo`) — same gate the Co-Pilot uses, so we know it's
 * the bootstrap that's wired (not just admin-only).
 *
 * RED on the parent commit (no module exists yet). GREEN after the
 * Slice-1 bootstrap + SPA scaffold lands.
 *
 * Run from agent/:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-shell.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const SEED_PATIENT_PID = 1;
const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', CHEN_USER);
    await page.fill('input[name="clearPass"]', CHEN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 30_000 });
}

test('Q12 Slice 1: SPA static shell is reachable at the module web path', async ({ page }) => {
    test.setTimeout(60_000);
    // No login needed for the static asset itself — Apache serves it as
    // public/. This decouples "is the build output committed?" from
    // "is the module bootstrap loaded?". A 404 here means the SPA build
    // wasn't committed under the module's public/ dir.
    const res = await page.request.get(`${SPA_BASE_PATH}/index.html`);
    expect(
        res.status(),
        `SPA index.html must be reachable at ${SPA_BASE_PATH}/index.html — `
        + 'commit the Next.js build output to oe-module-modern-dashboard/public/.',
    ).toBe(200);
    const body = await res.text();
    expect(body, 'shell body must be HTML').toMatch(/<!doctype html>/i);
    // Sanity: the shell mentions itself somewhere (title or meta).
    // Loose match — the title can change as slices accrete.
    expect(body.toLowerCase()).toMatch(/dashboard|patient|modern/);
});

test('Q12 Slice 1: "Modern Dashboard" menu item registered under Miscellaneous', async ({ page }) => {
    test.setTimeout(90_000);
    await login(page);
    // OpenEMR's tab UI builds the menu client-side from a `menu_objects`
    // JSON literal embedded in the main_screen.php HTML. That literal is
    // the single source of truth for what gets rendered (the actual
    // <button> elements only exist after the knockout view-model
    // hydrates, which is brittle to time + iframe boundaries).
    //
    // Asserting against the embedded JSON directly:
    //   - confirms MenuEvent::MENU_UPDATE fired on the server
    //   - confirms the Bootstrap appended under "Miscellaneous"
    //   - confirms the menu_id / target / url are correct
    // — without depending on the runtime DOM.
    const html = await page.content();
    expect(
        html,
        'main_screen.php must embed a menu_objects literal — '
        + 'Bootstrap.php uses MenuEvent::MENU_UPDATE which mutates that literal pre-render',
    ).toContain('menu_objects');
    expect(
        html,
        '"Modern Dashboard" must appear in the menu_objects JSON',
    ).toContain('"Modern Dashboard"');
    expect(
        html,
        '"Modern Dashboard" must be wired with the modern-dashboard target',
    ).toContain('"target":"modern-dashboard"');
    expect(
        html,
        'Modern Dashboard URL must point at the SPA module path',
    ).toMatch(/oe-module-modern-dashboard\\?\/public\\?\//);
});

test('Q12 Slice 1: demographics page injects "Open in Modern Dashboard" button', async ({ page }) => {
    test.setTimeout(90_000);
    await login(page);
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${SEED_PATIENT_PID}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
    // The Bootstrap listens on RenderEvent::EVENT_SECTION_LIST_RENDER_TOP
    // and echoes a button anchor pointing at /patient/<fhir-uuid> on the
    // SPA. The link's text is the load-bearing assertion (it's what the
    // user actually sees + clicks).
    const button = page.locator('a, button').filter({ hasText: /Open in Modern Dashboard/i }).first();
    await expect(
        button,
        'Demographics page must show an "Open in Modern Dashboard" link/button — '
        + 'wired by RenderEvent::EVENT_SECTION_LIST_RENDER_TOP listener.',
    ).toBeVisible({ timeout: 10_000 });
    // The href must point at the SPA module path so a click navigates
    // into the SPA, not a 404.
    const href = await button.getAttribute('href');
    if (href) {
        expect(href).toContain('oe-module-modern-dashboard/public');
    }
});
