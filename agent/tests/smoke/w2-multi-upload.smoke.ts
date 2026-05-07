/**
 * W2 Group C — multi-upload audit modal regression smoke.
 *
 * Locks in `memory-bank/plans/plan_upload_audit_v1.md` §6 Group C / N2:
 * dropping multiple files opens ONE modal with prev/next chrome rather
 * than N modals fighting for focus.
 *
 * Coverage:
 *   1. Drop 3 files. Modal opens once. Counter shows `1/3`. Filename
 *      header shows the first file's name. Prev disabled, Next enabled.
 *   2. Click Next → counter `2/3`. Filename updates. Prev now enabled.
 *   3. Click Next → counter `3/3`. Next now disabled.
 *   4. Click Prev twice → back to `1/3`.
 *   5. Single-doc upload (1 file) keeps the queue chrome hidden — the
 *      arrows would have nothing to navigate.
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

function uniquePrefix(): string {
    return `w2-multi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function buildPdf(seed: string): Buffer {
    return Buffer.from([
        '%PDF-1.1',
        '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
        '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
        '3 0 obj << /Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 300 144] >> endobj',
        '% seed=' + seed,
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
    ].join('\n'));
}

function writeFixtureBatch(prefix: string, count: number): string[] {
    const dir = mkdtempSync(join(tmpdir(), 'w2-multi-'));
    const paths: string[] = [];
    for (let i = 0; i < count; i++) {
        const name = `${prefix}-cbc-${i + 1}.pdf`;
        const path = join(dir, name);
        writeFileSync(path, buildPdf(`${prefix}-${i}`));
        paths.push(path);
    }
    return paths;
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
    await setSessionPid(page, SEED_PATIENT_PID);
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.waitForFunction(
        (expected) => {
            const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
            return w.__W2_DEBUG_INT_PID === String(expected);
        },
        SEED_PATIENT_PID,
        { timeout: 15_000 },
    );
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'stub', testToken: token };
    }, CLEANUP_TOKEN);
}

interface CleanupBody {
    deleted?: { documents?: number; pending_extraction?: number };
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<CleanupBody> {
    if (!CLEANUP_TOKEN) return {};
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php';
    const resp = await page.request.post(url, {
        headers: {
            'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
            'Content-Type': 'application/json',
        },
        data: JSON.stringify({ filename_prefix: prefix }),
    });
    return await resp.json() as CleanupBody;
}

test('group-c: 3-file batch opens one modal with 1/3 counter and working arrows', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await openPanel(page);

    const paths = writeFixtureBatch(prefix, 3);
    try {
        // Drive the live #w2-upload-input with all 3 files at once. The
        // panel's change handler treats this as a batch — uploads all
        // three, then opens the modal once.
        await page.setInputFiles('#w2-upload-input', paths);

        // Wait for the modal + queue chrome.
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });
        await page.waitForFunction(() => {
            const w = window as unknown as { __W2_DEBUG_QUEUE_LENGTH?: number };
            return (w.__W2_DEBUG_QUEUE_LENGTH ?? 0) === 3;
        }, null, { timeout: 60_000 });


        // Counter at 1/3, header chrome visible, prev disabled, next enabled.
        await expect(page.locator('#w2-queue-header')).toBeVisible();
        await expect(page.locator('#w2-modal-counter')).toHaveText('1/3');
        await expect(page.locator('#w2-modal-prev')).toBeDisabled();
        await expect(page.locator('#w2-modal-next')).toBeEnabled();

        // Walk the queue and assert: each filename is one of the 3 we
        // uploaded, no filename repeats. Order is non-deterministic
        // because uploads run via Promise.allSettled and the queue is
        // sorted by pendingId (= SQL auto-increment from upload.php's
        // INSERT). Whichever upload wins the race gets the lowest
        // pendingId. Asserting `-cbc-2.pdf is at index 1` fails ~33%
        // of the time depending on which upload's INSERT lands first.
        const seenNames = new Set<string>();
        const recordCurrentFilename = async (counterExpected: string) => {
            await expect(page.locator('#w2-modal-counter')).toHaveText(counterExpected);
            const name = await page.locator('#w2-modal-filename').textContent();
            expect(name, `filename header at counter=${counterExpected}`).toMatch(/-cbc-[123]\.pdf$/);
            seenNames.add(String(name).trim());
        };
        await recordCurrentFilename('1/3');

        // Next → 2/3.
        await page.locator('#w2-modal-next').click();
        await expect(page.locator('#w2-modal-prev')).toBeEnabled();
        await expect(page.locator('#w2-modal-next')).toBeEnabled();
        await recordCurrentFilename('2/3');

        // Next → 3/3, next disabled.
        await page.locator('#w2-modal-next').click();
        await expect(page.locator('#w2-modal-next')).toBeDisabled();
        await expect(page.locator('#w2-modal-prev')).toBeEnabled();
        await recordCurrentFilename('3/3');

        // All 3 uploaded files must appear exactly once in the queue.
        expect(seenNames.size, `expected 3 unique filenames; got ${[...seenNames].join(', ')}`).toBe(3);

        // Prev twice → back to 1/3.
        await page.locator('#w2-modal-prev').click();
        await expect(page.locator('#w2-modal-counter')).toHaveText('2/3');
        await page.locator('#w2-modal-prev').click();
        await expect(page.locator('#w2-modal-counter')).toHaveText('1/3');
        await expect(page.locator('#w2-modal-prev')).toBeDisabled();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('group-c: processing a doc removes it from the queue (does not close the modal)', async ({ page }) => {
    // Regression for: "Clicking accept_db on doc 1 of 3 closed the
    // entire modal even though docs 2 and 3 hadn't been processed."
    // The handler for w2-review-outcome should splice the current
    // queue entry out, then re-open the modal at the same index
    // (now pointing at what used to be the next doc). Closing only
    // happens when the queue empties.
    const prefix = uniquePrefix();
    await login(page);
    await openPanel(page);

    const paths = writeFixtureBatch(prefix, 3);
    try {
        await page.setInputFiles('#w2-upload-input', paths);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });
        await page.waitForFunction(() => {
            const w = window as unknown as { __W2_DEBUG_QUEUE_LENGTH?: number };
            return (w.__W2_DEBUG_QUEUE_LENGTH ?? 0) === 3;
        }, null, { timeout: 60_000 });

        await expect(page.locator('#w2-modal-counter')).toHaveText('1/3');

        // Synthesize an accept_session outcome for the current doc.
        // Going through the iframe's actual accept button is brittle
        // (depends on review.js render timing); the postMessage is the
        // public seam panel.js consumes, so dispatch it directly.
        await page.evaluate(() => {
            window.postMessage({
                type: 'w2-review-outcome',
                action: 'accept_session',
                pending_id: 0, document_id: '', document_url: '',
                document_name: '', doc_type: 'lab_pdf',
                conversation_id: '', status: 200, body: '{}',
            }, '*');
        });

        // Modal must STILL be open and counter must now read 1/2 (the
        // first doc was spliced out; what was 2/3 is now 1/2).
        await expect(page.locator('#w2-review-modal')).not.toBeHidden();
        await expect(page.locator('#w2-modal-counter')).toHaveText('1/2');

        // Process again → 1/1 (single-doc queue, chrome stays since
        // queueLength > 1 just stopped being true; chrome is now
        // hidden but the iframe is still showing the last doc).
        await page.evaluate(() => {
            window.postMessage({
                type: 'w2-review-outcome',
                action: 'deny',
                pending_id: 0, document_id: '', document_url: '',
                document_name: '', doc_type: 'lab_pdf',
                conversation_id: '', status: 200, body: '{}',
            }, '*');
        });
        await expect(page.locator('#w2-review-modal')).not.toBeHidden();
        await expect(page.locator('#w2-queue-header')).toBeHidden();

        // Process the last → modal must close.
        await page.evaluate(() => {
            window.postMessage({
                type: 'w2-review-outcome',
                action: 'accept_db',
                pending_id: 0, document_id: '', document_url: '',
                document_name: '', doc_type: 'lab_pdf',
                conversation_id: '', status: 200, body: '{}',
            }, '*');
        });
        await expect(page.locator('#w2-review-modal')).toBeHidden();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('group-c: single-file upload keeps queue chrome hidden', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await openPanel(page);

    const [path] = writeFixtureBatch(prefix, 1);
    try {
        await page.setInputFiles('#w2-upload-input', path);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });
        await page.waitForFunction(() => {
            const w = window as unknown as { __W2_DEBUG_QUEUE_LENGTH?: number };
            return (w.__W2_DEBUG_QUEUE_LENGTH ?? 0) === 1;
        }, null, { timeout: 60_000 });
        // With queueLength=1, the chrome row must be hidden.
        await expect(page.locator('#w2-queue-header')).toBeHidden();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
