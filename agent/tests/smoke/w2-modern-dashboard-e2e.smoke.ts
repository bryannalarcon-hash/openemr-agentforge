/**
 * W2 — Q12 Slice 10 — manual end-to-end demo path automated.
 *
 * Drives the full Modern Dashboard journey:
 *   1. Log in to OpenEMR.
 *   2. Navigate to the SPA via the demographics-page launcher
 *      (the in-page button injected by Bootstrap.php).
 *   3. Pick a patient via the picker.
 *   4. Land on /patient/?id=<uuid> and verify every card mounts:
 *      header, allergies, problems, meds, prescriptions, careteam,
 *      encounters. (Each card may render data, empty, or error —
 *      we just require the card shell to be present.)
 *   5. Confirm the Ask-Co-Pilot button is visible (mounting depends
 *      on the openemr_pid being threaded through the picker, which
 *      this path sets via the launcher's `?openemr_pid=` URL).
 *
 * The Langfuse trace verification is a separate smoke
 * (w2-langfuse-trace-verify) — this one only verifies the SPA
 * surfaces. The /spa-trace POST shape is already pinned by
 * tests/unit/http/spa-trace.test.ts on the agent side.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-e2e.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

const TEST_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const TEST_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';
const AGENT_DEV_TOKEN_URL = process.env['AGENT_DEV_TOKEN_URL'] ?? 'http://localhost:3000/dev/fhir-token';

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', TEST_USER);
    await page.fill('input[name="clearPass"]', TEST_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    // OpenEMR's post-login URL varies (`main.php`, `main_screen.php`,
    // `main_info.php` depending on version + session state); match
    // them all by waiting for any `/main` URL.
    await page.waitForURL(/\/main(\.php|_screen\.php|_info\.php)/, { timeout: 30_000 });
}

async function fetchAnyPatient(page: Page): Promise<{ id: string; pid?: string }> {
    const tokRes = await page.request.get(AGENT_DEV_TOKEN_URL);
    expect(tokRes.status()).toBe(200);
    const token = ((await tokRes.json()) as { access_token?: string }).access_token!;
    const fhir = await page.request.get('http://localhost:8300/apis/default/fhir/Patient?_count=1', {
        headers: { authorization: `Bearer ${token}` },
    });
    expect(fhir.status()).toBe(200);
    const bundle = (await fhir.json()) as { entry?: Array<{ resource?: { id?: string } }> };
    const id = bundle.entry?.[0]?.resource?.id;
    expect(typeof id).toBe('string');
    return { id: id! };
}

test('Q12 Slice 10: full demo path — login → picker → patient → cards', async ({ page }) => {
    test.setTimeout(120_000);
    await login(page);

    const target = await fetchAnyPatient(page);
    // Open the SPA via the picker entry point. The demographics-page
    // launcher button passes `?openemr_pid=<pid>` — we synthesize that
    // here so the Ask-Co-Pilot mount gate is exercised end-to-end.
    // Pid 1 is OpenEMR's seeded admin patient on dev-easy.
    await page.goto(`${SPA_BASE_PATH}/?openemr_pid=1`);

    // Picker renders, banner present.
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-testid="picker-pid-banner"]')).toContainText(/pid=1/);

    // Click the target patient row.
    const targetRow = page.locator(`[data-testid="picker-row"][data-patient-id="${target.id}"]`);
    await expect(targetRow).toBeVisible();
    await targetRow.click();
    await expect(page).toHaveURL(new RegExp(`/patient/\\?id=${target.id}`), { timeout: 10_000 });

    // Header mounts with patient data.
    await expect(page.locator('[data-testid="patient-header"]')).toBeVisible({ timeout: 30_000 });

    // Every card shell mounts. The card may render data, empty, or
    // error depending on what's in the seeded patient — all three are
    // valid; only the card shell's presence is the load-bearing check.
    for (const stem of ['allergies', 'problems', 'meds', 'prescriptions', 'careteam', 'encounters']) {
        await expect(
            page.locator(`[data-testid="${stem}-card"]`),
            `${stem} card shell must mount`,
        ).toBeVisible({ timeout: 15_000 });
    }

    // Ask-Co-Pilot button mounts because openemr_pid was threaded
    // through the picker.
    await expect(page.locator('[data-testid="ask-copilot-button"]')).toBeVisible();
});

test('Q12 Slice 10: cards grid reaches the encounters tile (Slice 7)', async ({ page }) => {
    test.setTimeout(60_000);
    await login(page);
    const target = await fetchAnyPatient(page);
    await page.goto(`${SPA_BASE_PATH}/patient/?id=${encodeURIComponent(target.id)}`);
    await expect(page.locator('[data-testid="encounters-card"]')).toBeVisible({ timeout: 30_000 });
});
