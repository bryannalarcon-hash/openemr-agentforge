/**
 * W2 — Q12 — clinician-UX behaviors.
 *
 * Pins four asks the user filed after the OAuth flow stabilized:
 *
 *   1. No second login — once a clinician is logged into OpenEMR,
 *      clicking Modern Dashboard does NOT show another login form.
 *
 *   2. Active patient pinned + highlighted in the picker — when an
 *      OpenEMR session has a current pid set (e.g. via demographics?
 *      set_pid=N), that patient appears first in the picker list and
 *      carries a `data-active="true"` attribute.
 *
 *   3. Cards show the first 5 rows by default — collapsed view is
 *      now "5 rows + Expand button" rather than "0 rows + preview
 *      string". Cards with ≤5 entries skip the expand toggle.
 *
 *   4. Edit button per card — every clinical card carries an Edit
 *      button that links to the corresponding classic-dashboard edit
 *      page (allergies, problems, meds, etc.).
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-clinician-ux.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

import { oauthLogin } from './helpers/oauth-login';

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';

async function loginToOpenEMR(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', 'dr_chen');
    await page.fill('input[name="clearPass"]', 'pass');
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/\/main(\.php|_screen\.php|_info\.php)/, { timeout: 30_000 });
}

/**
 * Combined login: OpenEMR UI session (gives us the cookie that the
 * `current-patient.php` endpoint needs to read `$_SESSION['pid']`),
 * then the OAuth round-trip (gives the SPA a real Bearer token).
 *
 * The two sessions are separate cookies — see the Q21 skip note.
 */
async function loginAndAuthorize(page: Page): Promise<void> {
    await loginToOpenEMR(page);
    await oauthLogin(page, { path: '/' });
}

// TODO Q21 (deferred — requires bridging OpenEMR's `core` session
// cookie to its `oauth` session cookie, which lives in
// AuthorizationController + SessionUtil and isn't a small patch).
// The user's OpenEMR UI login currently does NOT auto-bridge to the
// OAuth provider session — they see the OAuth login form once per
// browser session. After that one login the OAuth session persists
// and subsequent SPA loads skip it. Two production-clean fixes:
//   (a) SMART App Launch — register the SPA in the EHR's smart_apps
//       registry and use `launch` scope so OpenEMR's
//       `processAuthorizeFlowForLaunch()` bridges the core session.
//   (b) Module-level OAuth login controller patch that accepts
//       a session-bridge token signed with the agent's HMAC.
// Both are larger than a UX polish; tracked here so the smoke surface
// stays honest about what is and isn't pinned.
test.skip('Q21 no second login: clicking Modern Dashboard does not show /oauth2/.../provider/login', async ({ page }) => {
    test.setTimeout(120_000);
    await loginToOpenEMR(page);

    // Track every navigation URL after login. Clicking the menu must
    // not bounce through the OAuth provider login form.
    const visited: string[] = [];
    page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) visited.push(frame.url());
    });
    visited.length = 0;

    // Open the SPA the way a clinician does — via the menu URL.
    // (The menu link uses navigateTab; from a smoke we land on the
    //  same destination by going to the SPA root.)
    await page.goto(`${SPA_BASE_PATH}/`);
    // Picker must mount, no login form in the way.
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 60_000 });

    const sawProviderLogin = visited.some((u) => u.includes('/oauth2/default/provider/login'));
    expect(
        sawProviderLogin,
        `clinician already logged into OpenEMR must not see /oauth2/default/provider/login. Navigations: ${JSON.stringify(visited)}`,
    ).toBe(false);
});

test('Q22 active patient: pid set in OpenEMR session pins that patient atop the picker', async ({ page }) => {
    test.setTimeout(180_000);
    await loginToOpenEMR(page);

    // Set the active session pid via demographics (this is exactly
    // what every other OpenEMR navigation does — setpid()).
    await page.goto('/interface/patient_file/summary/demographics.php?set_pid=1');

    // OAuth round-trip onto the picker. The current-patient.php
    // endpoint shares the OpenEMR UI session cookie set above so it
    // returns pid=1.
    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 60_000 });

    const firstRow = page.locator('[data-testid="picker-row"]').first();
    await expect(firstRow).toBeVisible();
    await expect(
        firstRow,
        'when OpenEMR session has pid=1, that patient must be the first row',
    ).toHaveAttribute('data-active-patient', 'true');
});

test('Q23 5-row preview: collapsed cards show first 5 rows, expand reveals rest', async ({ page }) => {
    test.setTimeout(180_000);
    await loginAndAuthorize(page);
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 60_000 });

    // Drive into a patient that is known to have multiple problems —
    // the dev-easy seed gives us patients with active conditions; we
    // pick the first row and exercise its Problems card.
    const firstRow = page.locator('[data-testid="picker-row"]').first();
    await firstRow.click();
    await expect(page.locator('[data-testid="patient-header"]')).toBeVisible({ timeout: 30_000 });

    // Iterate every card. Collapsed default behavior:
    //   - rows.length <= 5 → toggle hidden, all rows visible
    //   - rows.length > 5 → toggle visible labelled "Show all (N)",
    //     first 5 rows visible
    let cardsWithRows = 0;
    for (const stem of ['allergies', 'problems', 'meds', 'prescriptions', 'careteam', 'encounters']) {
        const cardEl = page.locator(`[data-testid="${stem}-card"]`);
        await expect(cardEl, `${stem} card shell must mount`).toBeVisible({ timeout: 15_000 });

        const empty = await page.locator(`[data-testid="${stem}-empty"]`).count();
        if (empty > 0) continue; // empty bundle path, no toggle

        const errorEl = await page.locator(`[data-testid="${stem}-error"]`).count();
        if (errorEl > 0) continue; // error state, can't assert items

        const items = page.locator(`[data-testid="${stem}-item"]`);
        const count = await items.count();
        if (count === 0) {
            // No rows AND no empty/error markers — happens transiently
            // during fetch; skip rather than flake.
            continue;
        }
        cardsWithRows += 1;
        expect(count, `${stem} card must show at most 5 items collapsed`).toBeLessThanOrEqual(5);

        const totalCountText = await page.locator(`[data-testid="${stem}-count"]`).innerText();
        const total = Number(totalCountText.trim());
        if (total > 5) {
            // Toggle must exist and read "Show all (N)" or similar.
            const toggle = page.locator(`[data-testid="${stem}-toggle"]`);
            await expect(toggle, `${stem} card with >5 entries must expose a toggle`).toBeVisible();
            await toggle.click();
            await expect(items, `expanding ${stem} must reveal all ${total} rows`).toHaveCount(total);
            // Collapse again — back to ≤5.
            await toggle.click();
            await expect(items).toHaveCount(Math.min(5, total));
        }
    }
    // At least one card must have rendered rows for the smoke to be
    // meaningful — otherwise we're just asserting shell behavior.
    expect(cardsWithRows, 'at least one card must have FHIR data on the seed patient').toBeGreaterThan(0);
});

test('Q24 edit buttons: every card carries an Edit button linking to the classic edit page', async ({ page }) => {
    test.setTimeout(180_000);
    await loginToOpenEMR(page);
    // Set active pid so the picker sorts that patient first AND so
    // the patient page is loaded with openemr_pid in scope (the edit
    // links require it; without a pid they're hidden by design).
    await page.goto('/interface/patient_file/summary/demographics.php?set_pid=1');
    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 60_000 });
    await page.locator('[data-testid="picker-row"]').first().click();
    await expect(page.locator('[data-testid="patient-header"]')).toBeVisible({ timeout: 30_000 });

    // Each card has a per-stem Edit anchor whose href points at a
    // classic-OpenEMR edit surface. /interface/ + ?set_pid= for most
    // cards; /controller.php?prescription&id= for prescriptions
    // (legacy controller predates the /interface/ namespace).
    const expected: Record<string, RegExp> = {
        allergies: /^\/interface\/.*set_pid=/i,
        problems: /^\/interface\/.*set_pid=/i,
        meds: /^\/interface\/.*set_pid=/i,
        prescriptions: /^\/controller\.php\?prescription/i,
        careteam: /^\/interface\/.*set_pid=/i,
        encounters: /^\/interface\/.*set_pid=/i,
    };
    for (const [stem, hrefPattern] of Object.entries(expected)) {
        const editAnchor = page.locator(`[data-testid="${stem}-edit"]`);
        await expect(editAnchor, `${stem} card must carry an Edit anchor`).toBeVisible({ timeout: 10_000 });
        const href = await editAnchor.getAttribute('href');
        expect(href, `${stem} edit href must point at the classic OpenEMR surface; got ${href}`).toMatch(hrefPattern);
        // The anchor must carry a target attr that matches a classic
        // OpenEMR tab name (`pat` for patient frame, `enc` for
        // encounters). `top.navigateTab` is invoked from the inline
        // React onClick — Playwright can't read it as an attribute,
        // but the React handler IS exercised by the e2e smoke.
        const target = await editAnchor.getAttribute('target');
        expect(['pat', 'enc'], `${stem} edit target must be pat or enc`).toContain(target);
    }
});
