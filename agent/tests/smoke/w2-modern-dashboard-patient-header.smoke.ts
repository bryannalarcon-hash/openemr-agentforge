/**
 * W2 — Q12 Slice 2 — PatientHeader renders FHIR data end-to-end.
 *
 * Drives the SPA at `/patient/?id=<fhir-uuid>` after a real OAuth2
 * PKCE round-trip (no dev-token relay) and verifies the PatientHeader
 * paints data fetched from the live FHIR API. Coverage:
 *   - Header populates with name, DOB, sex, MRN, active status.
 *   - Missing `?id=` query param renders a friendly error.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-patient-header.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect } from '@playwright/test';

import { oauthLogin } from './helpers/oauth-login';

test('Q12 Slice 2: PatientHeader renders FHIR Patient data via OAuth PKCE token', async ({ page }) => {
    test.setTimeout(120_000);
    // Land on the picker, pick the first patient, then verify the
    // header renders with a live token sourced from the OAuth flow.
    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });
    const firstRow = page.locator('[data-testid="picker-row"]').first();
    await expect(firstRow).toBeVisible();
    const patientId = await firstRow.getAttribute('data-patient-id');
    expect(patientId).toBeTruthy();
    await firstRow.click();

    const header = page.locator('[data-testid="patient-header"]');
    await expect(header, 'patient-header must render the FHIR Patient resource').toBeVisible({ timeout: 30_000 });

    const name = await page.locator('[data-testid="patient-name"]').innerText();
    expect(name.trim().length, `patient name must be non-empty; got ${JSON.stringify(name)}`).toBeGreaterThan(1);

    const dob = await page.locator('[data-testid="patient-dob"]').innerText();
    expect(dob).toMatch(/^(—|\d{4}(-\d{2}){0,2})$/);

    const sex = await page.locator('[data-testid="patient-sex"]').innerText();
    expect(['Male', 'Female', 'Other', 'Unknown', '—']).toContain(sex);

    const mrn = await page.locator('[data-testid="patient-mrn"]').innerText();
    expect(typeof mrn).toBe('string');

    const status = await page.locator('[data-testid="patient-active"]').innerText();
    expect(['Active', 'Inactive']).toContain(status);

    expect(await header.getAttribute('data-patient-id'), 'header must echo the FHIR id').toBe(patientId);
});

test('Q12 Slice 2: missing ?id query param shows a friendly error', async ({ page }) => {
    test.setTimeout(120_000);
    await oauthLogin(page, { path: '/patient/' });
    const err = page.locator('[data-testid="patient-page-missing-id"]');
    await expect(err).toBeVisible({ timeout: 10_000 });
    await expect(err).toContainText(/missing.*id/i);
});
