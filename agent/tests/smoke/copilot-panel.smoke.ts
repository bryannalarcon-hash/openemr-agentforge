/**
 * Real-browser smoke test for the Co-Pilot panel.
 *
 * Logs into OpenEMR as a real user, navigates to tab.php, and asserts:
 *   1. tab.php injects window.__COPILOT_TOKEN__ (HMAC JWT)
 *   2. The briefing renders OR a clear toast surfaces
 *
 * Run from agent/:
 *   npx playwright test tests/smoke/copilot-panel.smoke.ts --config tests/smoke/playwright.config.ts
 */

import { test, expect } from '@playwright/test';

const USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';

test('briefing loads end-to-end via the panel', async ({ page }) => {
  const consoleLines: string[] = [];
  page.on('console', (msg) => {
    consoleLines.push(`[${msg.type()}] ${msg.text()}`);
  });
  page.on('pageerror', (err) => {
    consoleLines.push(`[pageerror] ${err.message}`);
  });

  await page.goto('/interface/login/login.php?site=default');
  await page.fill('input[name="authUser"]', USER);
  await page.fill('input[name="clearPass"]', PASS);
  await page.click('button[type="submit"], input[type="submit"]');
  await page.waitForURL(/main\.php/, { timeout: 15_000 });

  await page.goto(
    '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
    { waitUntil: 'domcontentloaded' },
  );

  const injected = await page.evaluate(() => {
    const w = window as Window & {
      __COPILOT_TOKEN__?: string;
      __COPILOT_FHIR_APPT_ID__?: string;
      __COPILOT_FHIR_PATIENT_ID__?: string;
      __COPILOT_API_URL__?: string;
      __COPILOT_CLINICIAN_ROLE__?: string;
    };
    return {
      token:   typeof w.__COPILOT_TOKEN__ === 'string' ? w.__COPILOT_TOKEN__ : '',
      apptId:  w.__COPILOT_FHIR_APPT_ID__ ?? '',
      fhirPid: w.__COPILOT_FHIR_PATIENT_ID__ ?? '',
      apiUrl:  w.__COPILOT_API_URL__ ?? '',
      role:    w.__COPILOT_CLINICIAN_ROLE__ ?? '',
    };
  });
  console.log('Injected globals:', JSON.stringify(injected, null, 2));

  expect(injected.token, 'tab.php must inject __COPILOT_TOKEN__ (HMAC JWT)')
    .toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  expect(injected.apiUrl).toMatch(/^https?:\/\//);
  expect(injected.role).toBeTruthy();

  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);

  const briefingText = await page.locator('#briefing-body').innerText().catch(() => '');
  console.log('Briefing text (first 200):', briefingText.slice(0, 200));

  const toasts = await page.locator('.copilot-toasts').allInnerTexts();
  if (toasts.length > 0) console.log('Toasts surfaced:', toasts);

  console.log('--- last 30 console lines ---');
  consoleLines.slice(-30).forEach((l) => console.log(l));

  expect(briefingText.length, 'briefing should have rendered text').toBeGreaterThan(20);
  expect(briefingText.toLowerCase()).not.toContain('unavailable');
  expect(briefingText.toLowerCase()).not.toContain('session not established');
});
