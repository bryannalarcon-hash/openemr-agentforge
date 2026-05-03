/**
 * Active-problem-list paraphrase smoke.
 *
 * Asserts the new Class-B-on-display-fields heuristic:
 *   - Pick a patient with multiple active conditions (Aufderhar)
 *   - Ask for the full active problem list
 *   - The response must list more than just a literal-match subset
 *     (was returning 4-of-N before the fix because Class A rejected
 *     paraphrased SNOMED display strings)
 */
import { test, expect } from '@playwright/test';

const USER = 'dr_chen';
const PASS = 'pass';
// Aufderhar — a manual picker patient known to have several active conditions.
const PATIENT = {
  fhirId: 'a1a5edf1-a1ac-4dfd-842e-c857a182e436',
  surname: 'Aufderhar',
};

test('active problems list returns paraphrased items without Class-A rejecting them', async ({ page }) => {
  await page.goto('/interface/login/login.php?site=default');
  await page.fill('input[name="authUser"]', USER);
  await page.fill('input[name="clearPass"]', PASS);
  await page.click('button[type="submit"]');
  await page.waitForURL(/main\.php/, { timeout: 15_000 });
  await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => undefined);

  // Switch to Aufderhar via picker
  await page.locator('#patient-picker-toggle').click();
  await page.locator('#patient-picker').waitFor({ state: 'visible' });
  await page.locator('#patient-picker-search').fill(PATIENT.surname);
  await page.locator(`#patient-picker-list li[data-fhir-id="${PATIENT.fhirId}"]`).click();
  await page.locator('#patient-picker').waitFor({ state: 'hidden' });

  // Ask
  const bubblesBefore = await page.locator('[data-testid="assistant-bubble"]').count();
  await page.locator('#chat-input').fill('List ALL active conditions on this patient\'s problem list. Use one bullet per condition.');
  await page.locator('#send-button').click();
  await page.waitForFunction(
    (n) => {
      const els = document.querySelectorAll('[data-testid="assistant-bubble"]');
      if (els.length <= n) return false;
      const last = els[els.length - 1] as HTMLElement;
      return Boolean(last && last.innerText.trim().length > 20);
    },
    bubblesBefore,
    { timeout: 60_000 },
  );

  const reply = await page.evaluate(() => {
    const els = document.querySelectorAll('[data-testid="assistant-bubble"]');
    return (els[els.length - 1] as HTMLElement).innerText.trim();
  });
  console.log('REPLY:\n', reply);
  console.log('REPLY length:', reply.length);

  // The trim-on-failure footer is "(N items hidden — verification failed)".
  // After the fix, no items should be silently dropped because Class B
  // judges the paraphrase semantically.
  const trimMatch = reply.match(/\((\d+)\s+items?\s+hidden/i);
  if (trimMatch) {
    console.log('TRIM footer present, hidden count:', trimMatch[1]);
  }
  expect(trimMatch?.[1] ?? '0', 'no items should be trimmed by the verifier on a list answer')
    .toBe('0');
});
