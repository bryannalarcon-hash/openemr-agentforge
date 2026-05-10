/**
 * W2 — Q12 Slice 5 — patient picker fetches Patient bundle, search
 * filters client-side, click navigates to the patient page.
 *
 * Closes the Q12 done-when criteria for the picker entry point.
 *
 * Requires the agent to be running with DEV_FHIR_TOKEN_MINT=allow so
 * the SPA's getToken indirection (mode='dev' in this smoke env) can
 * mint a system-scoped token via /dev/fhir-token.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-picker.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';
const AGENT_DEV_TOKEN_URL = process.env['AGENT_DEV_TOKEN_URL'] ?? 'http://localhost:3000/dev/fhir-token';

interface PatientResource {
    readonly resourceType?: string;
    readonly id?: string;
    readonly name?: ReadonlyArray<{ readonly family?: string; readonly given?: ReadonlyArray<string>; readonly text?: string }>;
}

interface PatientBundleEntry {
    readonly resource?: PatientResource;
}

interface FhirBundle {
    readonly entry?: ReadonlyArray<PatientBundleEntry>;
}

async function fetchFirstFewPatients(page: Page): Promise<ReadonlyArray<PatientResource>> {
    const tokRes = await page.request.get(AGENT_DEV_TOKEN_URL);
    expect(tokRes.status(), 'agent /dev/fhir-token must be reachable').toBe(200);
    const token = ((await tokRes.json()) as { access_token?: string }).access_token!;
    const fhir = await page.request.get('http://localhost:8300/apis/default/fhir/Patient?_count=5', {
        headers: { authorization: `Bearer ${token}` },
    });
    expect(fhir.status()).toBe(200);
    const bundle = (await fhir.json()) as FhirBundle;
    const patients: PatientResource[] = [];
    for (const e of bundle.entry ?? []) {
        if (e.resource && typeof e.resource.id === 'string') patients.push(e.resource);
    }
    expect(patients.length, 'OpenEMR seed must have at least one patient').toBeGreaterThan(0);
    return patients;
}

test('Q12 Slice 5: picker lists patients, search filters, click navigates', async ({ page }) => {
    test.setTimeout(60_000);
    const patients = await fetchFirstFewPatients(page);
    const target = patients[0]!;

    await page.goto(`${SPA_BASE_PATH}/`);

    // Picker shell renders, table populates with at least the seeded patients.
    const table = page.locator('[data-testid="picker-table"]');
    await expect(table, 'picker must render a table once patients load').toBeVisible({ timeout: 30_000 });

    const rows = page.locator('[data-testid="picker-row"]');
    await expect(rows.first()).toBeVisible();
    const initialCount = await rows.count();
    expect(initialCount, 'picker must render >= 1 patient row').toBeGreaterThan(0);

    // Filter by a unique substring of the target patient's name. Pick
    // a stable token from the family / given fields.
    const first = target.name?.[0];
    const candidate = first?.family ?? first?.given?.[0] ?? first?.text ?? '';
    expect(candidate.length, 'target patient must have a name to filter on').toBeGreaterThan(0);
    const search = page.locator('[data-testid="picker-search"]');
    await search.fill(candidate);

    // Filter shrinks the rows to those containing the substring.
    await expect.poll(async () => rows.count(), { timeout: 5_000 }).toBeGreaterThan(0);
    const filtered = await rows.count();
    expect(filtered).toBeLessThanOrEqual(initialCount);

    // Clearing the search restores the full list.
    await search.fill('');
    await expect.poll(async () => rows.count(), { timeout: 5_000 }).toBe(initialCount);

    // Navigate by clicking a target row. Match on the patient-id data
    // attribute so we land on the deterministic FHIR uuid.
    const targetRow = page.locator(`[data-testid="picker-row"][data-patient-id="${target.id}"]`);
    await expect(targetRow).toBeVisible();
    await targetRow.click();
    await expect(page).toHaveURL(new RegExp(`/patient/\\?id=${target.id}`), { timeout: 10_000 });
});

test('Q12 Slice 5: openemr_pid handoff banner renders', async ({ page }) => {
    await page.goto(`${SPA_BASE_PATH}/?openemr_pid=42`);
    await expect(page.locator('[data-testid="picker-pid-banner"]')).toContainText(/pid=42/);
});
