/**
 * W2 Group D follow-up — dup_check.file MUST NOT fire when the prior
 * upload's extraction failed.
 *
 * Reproduces a user-reported regression: after a multi-file batch
 * where some uploads' extractions failed silently, retrying the same
 * files showed a "Heads up: this file was already imported on …" toast
 * even though the prior attempt had no usable data. The user reasonably
 * expects "the previous attempt failed, this is a fresh try, not a dup."
 *
 * Coverage:
 *   1. Upload a stub doc → succeeds, extraction_json populated.
 *   2. NULL its extraction_json via w2-test-seed.php
 *      (mode=clear_extraction) — simulates a prior failed extraction.
 *   3. Upload the SAME bytes again, same patient.
 *   4. Assert response.data.dup_check.file is null/absent. Without the
 *      fix it returns the prior document_id and the user gets a
 *      misleading "this file was already imported" toast.
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';

function uniquePrefix(): string {
    return `w2-dupafterfail-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

async function clearExtractionViaSeed(page: Page, pendingId: number): Promise<void> {
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-seed.php';
    const resp = await page.request.post(url, {
        headers: {
            'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
            'Content-Type': 'application/json',
        },
        data: JSON.stringify({ mode: 'clear_extraction', pending_id: pendingId }),
    });
    expect(resp.status(), `seed clear must succeed; body=${await resp.text()}`).toBe(200);
}

async function getCsrf(page: Page): Promise<string> {
    await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });
    return await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
}

test('group-d follow-up: re-uploading after a failed extraction does NOT flag dup', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, 1);
    const csrf = await getCsrf(page);
    const buf = buildPdf(prefix);

    try {
        // 1. First upload (stub) — succeeds with extraction_json populated.
        const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php';
        const headers = {
            'X-CSRF-Token': csrf,
            'X-W2-Extract-Mode': 'stub',
            'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
        };
        const multipart = (filename: string) => ({
            csrf_token_form: csrf,
            patient_id: '1',
            doc_type: 'lab_pdf',
            file: { name: filename, mimeType: 'application/pdf', buffer: buf },
        });

        const first = await page.request.post(url, { headers, multipart: multipart(`${prefix}-attempt1.pdf`) });
        const firstJson = await first.json() as {
            status: string;
            data?: { pending_id?: number; document_id?: string; dup_check?: { file?: unknown } };
        };
        expect(firstJson.status).toBe('ok');
        const firstPendingId = Number(firstJson.data?.pending_id ?? 0);
        expect(firstPendingId).toBeGreaterThan(0);

        // 2. Simulate a failed extraction: NULL out the row's
        // extraction_json. (In production this state happens when the
        // agent /extract returns a non-200 — extraction_json stays NULL.)
        await clearExtractionViaSeed(page, firstPendingId);

        // 3. Upload the SAME bytes again under a different filename.
        const second = await page.request.post(url, { headers, multipart: multipart(`${prefix}-attempt2.pdf`) });
        const secondJson = await second.json() as {
            status: string;
            data?: { pending_id?: number; dup_check?: { file?: { document_id?: number } | null } };
        };
        expect(secondJson.status).toBe('ok');

        // The fix: dup_check.file must be null because the prior upload
        // had NULL extraction_json (= failed). Without the fix, this is
        // a non-null object pointing at the failed prior attempt.
        const fileDup = secondJson.data?.dup_check?.file ?? null;
        expect(fileDup,
            `expected no dup flag after a failed prior extraction. got=${JSON.stringify(fileDup)}`)
            .toBeNull();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
