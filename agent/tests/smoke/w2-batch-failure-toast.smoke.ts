/**
 * W2 Group C follow-up — multi-file batch failure summary toast.
 *
 * Reproduces user-reported regression: in a multi-file upload, only 1
 * of N had extracted fields and there was no clear indication WHICH
 * files failed. Per-file 6s-auto-dismiss toasts were stacking and
 * disappearing before the user could read them; the silently-empty
 * forms looked like a bug.
 *
 * Coverage:
 *   1. Drop 3 files via the live #w2-upload-input.
 *   2. The agent runs in `fail` mode (X-Extract-Mode: fail) so every
 *      /extract returns 502 — simulates the real-Anthropic timeout
 *      / rate-limit case the user hit.
 *   3. After the batch settles, assert ONE persistent summary toast
 *      is rendered. The toast text must contain every uploaded
 *      filename so the user can see which files need manual entry.
 *   4. The toast must NOT auto-dismiss (data-testid='error-toast-persistent').
 *
 * Requires the agent to be running with EXTRACT_TEST_OVERRIDE=allow.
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
    return `w2-failtoast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    const dir = mkdtempSync(join(tmpdir(), 'w2-failtoast-'));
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

async function openPanelInFailMode(page: Page): Promise<void> {
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${SEED_PATIENT_PID}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.waitForFunction((expected) => {
        const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
        return w.__W2_DEBUG_INT_PID === String(expected);
    }, SEED_PATIENT_PID, { timeout: 15_000 });
    // Set the test seam to force every /extract to return 502.
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'fail', testToken: token };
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

test('group-c follow-up: 3-file batch where every extraction fails shows ONE persistent summary toast naming every file', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await openPanelInFailMode(page);

    const paths = writeFixtureBatch(prefix, 3);
    const expectedFilenames = paths.map((p) => p.split('/').pop() ?? '');
    expect(expectedFilenames.length).toBe(3);
    expect(expectedFilenames.every((n) => n.length > 0)).toBe(true);

    try {
        // Drive the live batch upload — triggers parallel uploads that
        // all 502.
        await page.setInputFiles('#w2-upload-input', paths);

        // Wait for the persistent summary toast to mount. There should
        // be exactly ONE such toast at end-of-batch, regardless of
        // failure count.
        await page.waitForSelector('[data-testid="error-toast-persistent"]', { timeout: 60_000 });
        const toasts = await page.locator('[data-testid="error-toast-persistent"]').all();
        expect(toasts.length,
            'must render exactly one persistent summary toast for the batch')
            .toBe(1);

        const toastText = await toasts[0].textContent();
        expect(toastText, 'toast must mention "Extraction failed"').toMatch(/Extraction failed/i);
        for (const fn of expectedFilenames) {
            expect(toastText,
                `summary toast must name each failed file. missing="${fn}", got="${toastText}"`)
                .toContain(fn);
        }

        // The persistent toast does NOT auto-dismiss. Assert it's still
        // visible after the 6s the regular toast would have used.
        await page.waitForTimeout(6500);
        await expect(page.locator('[data-testid="error-toast-persistent"]')).toBeVisible();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('group-c follow-up: successful batch does NOT render any persistent toast', async ({ page }) => {
    // Negative case: when no failures, the summary toast must not appear
    // (otherwise users see false-alarm errors on every successful batch).
    const prefix = uniquePrefix();
    await login(page);
    // Stub mode = all 3 succeed.
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${SEED_PATIENT_PID}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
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

    const paths = writeFixtureBatch(prefix, 2);
    try {
        await page.setInputFiles('#w2-upload-input', paths);
        // Wait for the modal so we know the batch settled.
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });
        // Persistent toast must NOT exist.
        const toasts = await page.locator('[data-testid="error-toast-persistent"]').count();
        expect(toasts, 'successful batch must not render any persistent summary toast').toBe(0);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
