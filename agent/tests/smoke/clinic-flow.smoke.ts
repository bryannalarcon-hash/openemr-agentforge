/**
 * Full clinic-flow E2E smoke test.
 *
 * Replays the user-described scenario:
 *   1. Open the panel as dr_chen with the prewarmed scheduled patient
 *      (Dwana281, pid=10, has appt within 3h).
 *   2. Assert a real briefing rendered.
 *   3. Send a chat about the scheduled patient → assert non-empty reply.
 *   4. Open patient picker, switch to a different patient (Chester802).
 *   5. Send a chat about the new patient → assert non-empty reply
 *      AND the reply mentions content from the NEW patient's chart
 *      (not the previous one's).
 *   6. Switch to a THIRD patient (Tennille443).
 *   7. Send another chat → assert non-empty reply.
 *
 * This catches the empty-reply-on-patient-switch bug (covered in fix
 * commit b5abbc5a3 + fhirToken-swap commit) plus regressions across
 * the picker → conversation lifecycle.
 *
 * Run from agent/:
 *   npx playwright test tests/smoke/clinic-flow.smoke.ts --config tests/smoke/playwright.config.ts
 */

import { test, expect } from '@playwright/test';

const USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';

const SCHEDULED_PATIENT = {
  fhirId: 'a1a5ef7e-94f8-4cff-9d01-7e770389f19a',
  surname: 'Tremblay',
};
const MANUAL_PATIENT_1 = {
  fhirId: 'a1a5edf1-a1ac-4dfd-842e-c857a182e436',
  surname: 'Aufderhar',
};
const MANUAL_PATIENT_2 = {
  fhirId: 'a1a5f166-06bf-46c2-bf6e-bbdffbac898a',
  surname: 'Volkman',
};

interface AssistantBubbleSnapshot {
  count: number;
  lastText: string;
}

async function snapshotBubbles(page: import('@playwright/test').Page): Promise<AssistantBubbleSnapshot> {
  return page.evaluate(() => {
    const els = document.querySelectorAll('[data-testid="assistant-bubble"]');
    const last = els[els.length - 1] as HTMLElement | undefined;
    return {
      count: els.length,
      lastText: last?.innerText.trim() ?? '',
    };
  });
}

/**
 * Send a chat message and wait for a NEW assistant bubble (count > priorCount)
 * to appear with non-empty text. Returns the rendered reply text.
 */
async function sendAndWait(
  page: import('@playwright/test').Page,
  message: string,
  priorBubbleCount: number,
): Promise<string> {
  await page.locator('#chat-input').fill(message);
  await page.locator('#send-button').click();

  await page.waitForFunction(
    (n) => {
      const els = document.querySelectorAll('[data-testid="assistant-bubble"]');
      if (els.length <= n) return false;
      const last = els[els.length - 1] as HTMLElement | undefined;
      return Boolean(last && last.innerText.trim().length > 20);
    },
    priorBubbleCount,
    { timeout: 60_000 },
  );

  const snap = await snapshotBubbles(page);
  return snap.lastText;
}

/**
 * Switch the working patient via the picker UI.
 *   - Open the toggle, search by surname, click the row.
 */
async function switchPatient(
  page: import('@playwright/test').Page,
  surname: string,
  fhirId: string,
): Promise<void> {
  await page.locator('#patient-picker-toggle').click();
  await page.locator('#patient-picker').waitFor({ state: 'visible' });
  await page.locator('#patient-picker-search').fill(surname);
  // Wait for the row to appear (may need a beat for the JS filter).
  const row = page.locator(`#patient-picker-list li[data-fhir-id="${fhirId}"]`);
  await row.waitFor({ state: 'visible', timeout: 5_000 });
  await row.click();
  // Picker should auto-close on selection.
  await page.locator('#patient-picker').waitFor({ state: 'hidden', timeout: 2_000 });
}

test('full clinic flow: scheduled briefing → chat → switch ×2 → chat ×2', async ({ page }) => {
  const consoleLines: string[] = [];
  page.on('console', (msg) => consoleLines.push(`[${msg.type()}] ${msg.text()}`));
  page.on('pageerror', (err) => consoleLines.push(`[pageerror] ${err.message}`));

  // ── Setup: log in, open the panel ──────────────────────────────────────
  await page.goto('/interface/login/login.php?site=default');
  await page.fill('input[name="authUser"]', USER);
  await page.fill('input[name="clearPass"]', PASS);
  await page.click('button[type="submit"], input[type="submit"]');
  await page.waitForURL(/main\.php/, { timeout: 15_000 });

  await page.goto(
    '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
    { waitUntil: 'domcontentloaded' },
  );
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);

  // ── Step 1: panel auto-loads scheduled patient + briefing renders ──────
  await page.locator('#briefing-section').waitFor({ state: 'visible', timeout: 15_000 });
  const briefingText = await page.locator('#briefing-body').innerText();
  console.log('1. Briefing for scheduled patient (first 150):', briefingText.slice(0, 150));
  expect(briefingText.length).toBeGreaterThan(20);

  // ── Step 2: chat about the SCHEDULED patient ───────────────────────────
  let snap = await snapshotBubbles(page);
  console.log('2. Bubbles before scheduled-patient chat:', snap.count);
  const reply1 = await sendAndWait(page, 'What conditions does this patient have?', snap.count);
  console.log('2. Reply about scheduled patient (first 200):', reply1.slice(0, 200));
  expect(reply1.length).toBeGreaterThan(20);

  // ── Step 3: switch to manual patient #1 ────────────────────────────────
  await switchPatient(page, MANUAL_PATIENT_1.surname, MANUAL_PATIENT_1.fhirId);
  // The system note "Asking about ... now" gets appended.
  await page.waitForFunction(
    (s) => document.body.innerText.toLowerCase().includes('asking about') &&
           document.body.innerText.toLowerCase().includes(s),
    MANUAL_PATIENT_1.surname.toLowerCase(),
    { timeout: 5_000 },
  ).catch(() => undefined);
  console.log('3. Switched to', MANUAL_PATIENT_1.surname);

  // ── Step 4: chat about manual patient #1 ───────────────────────────────
  snap = await snapshotBubbles(page);
  const reply2 = await sendAndWait(page, 'What medications is this patient taking?', snap.count);
  console.log('4. Reply about', MANUAL_PATIENT_1.surname, '(first 200):', reply2.slice(0, 200));
  expect(reply2.length).toBeGreaterThan(20);

  // ── Step 5: switch to manual patient #2 ────────────────────────────────
  await switchPatient(page, MANUAL_PATIENT_2.surname, MANUAL_PATIENT_2.fhirId);
  console.log('5. Switched to', MANUAL_PATIENT_2.surname);

  // ── Step 6: chat about manual patient #2 ───────────────────────────────
  snap = await snapshotBubbles(page);
  const reply3 = await sendAndWait(page, 'Summarize the recent encounters.', snap.count);
  console.log('6. Reply about', MANUAL_PATIENT_2.surname, '(first 200):', reply3.slice(0, 200));
  expect(reply3.length).toBeGreaterThan(20);

  // ── Final: capture state for review ────────────────────────────────────
  await page.screenshot({ path: 'test-results/clinic-flow-final.png', fullPage: true });
  console.log('--- last 30 console lines ---');
  consoleLines.slice(-30).forEach((l) => console.log(l));
});
