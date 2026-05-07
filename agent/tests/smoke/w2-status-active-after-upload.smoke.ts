/**
 * W2 — chat-panel #status-text label survives an upload cycle.
 *
 * Regression for: after uploading a file, the "Active: <name>" label in
 * the panel header disappeared and the user could no longer see which
 * patient they were working on. Root cause: setStatus() and
 * updatePatientHeader() both write to the same DOM node (#status-text),
 * and the upload path's `setStatus('idle', '')` cleared the element
 * without restoring the patient label.
 *
 * Coverage:
 *   1. Pin pid=1, open the chat panel. Assert #status-text shows the
 *      patient label (matches /^(Active|Manual|Next|In visit): /).
 *   2. Trigger a stub upload via the live file input.
 *   3. Wait for the review modal to open (= setStatus('idle', '') has
 *      already run in uploadFile's finally block).
 *   4. Assert #status-text matches the patient-label pattern again —
 *      not empty, not "Extracting…".
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

const CLEANUP_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php';

const PATIENT_LABEL_RE = /^(Active|Manual|Next|In visit):/;

const MINIMAL_PDF = [
    '%PDF-1.1',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 300 144] >> endobj',
    'xref',
    '0 4',
    '0000000000 65535 f',
    '0000000018 00000 n',
    '0000000077 00000 n',
    '0000000139 00000 n',
    'trailer << /Size 4 /Root 1 0 R >>',
    'startxref',
    '232',
    '%%EOF',
    '',
].join('\n');

function uniquePrefix(): string {
    return `w2-status-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', CHEN_USER);
    await page.fill('input[name="clearPass"]', CHEN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });
}

async function setSessionPid(page: Page, pid: number): Promise<void> {
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${pid}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
}

async function openPanel(page: Page): Promise<void> {
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.waitForFunction((expected) => {
        const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
        return w.__W2_DEBUG_INT_PID === String(expected);
    }, SEED_PATIENT_PID, { timeout: 15_000 });
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'stub', testToken: token };
    }, CLEANUP_TOKEN);
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<void> {
    if (!CLEANUP_TOKEN) return;
    await page.request.post(CLEANUP_URL, {
        headers: { 'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN, 'Content-Type': 'application/json' },
        data: JSON.stringify({ filename_prefix: prefix }),
    });
}

test('status-text: active patient label survives a stub upload cycle', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, SEED_PATIENT_PID);
    await openPanel(page);

    // Baseline — patient header should be rendered already.
    const statusEl = page.locator('#status-text');
    await expect.poll(
        async () => (await statusEl.textContent() ?? '').trim(),
        { timeout: 5_000, message: 'status-text must show the patient label before upload' },
    ).toMatch(PATIENT_LABEL_RE);
    const baseline = ((await statusEl.textContent()) ?? '').trim();

    try {
        // Drop a single PDF through the live file input. uploadFile's
        // finally block fires setStatus('idle', '') after the pending_id
        // is queued; the modal then opens. By the time the modal is
        // visible the status-text clobber has already happened (or not).
        await page.setInputFiles('#w2-upload-input', {
            name: `${prefix}-cbc.pdf`,
            mimeType: 'application/pdf',
            buffer: Buffer.from(MINIMAL_PDF),
        });
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });
        await page.waitForFunction(() => {
            const w = window as unknown as { __W2_DEBUG_QUEUE_LENGTH?: number };
            return (w.__W2_DEBUG_QUEUE_LENGTH ?? 0) === 1;
        }, null, { timeout: 60_000 });

        // After the upload settles, the patient label must be back.
        // Pre-fix this fails: setStatus('idle','') wrote '' and never
        // re-ran updatePatientHeader, so the user sees an empty header
        // until the next chart-poller tick.
        const after = ((await statusEl.textContent()) ?? '').trim();
        expect(after,
            `#status-text must show the patient label after upload (was "${baseline}", got "${after}")`)
            .toMatch(PATIENT_LABEL_RE);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
