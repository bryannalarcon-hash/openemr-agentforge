/**
 * W2 — accept_db service-side writes (Task 3 in the v2 punch list).
 *
 * Before this commit, clicking "Accept (write to chart)" flipped
 * pending_extraction.status='accepted_db' but performed NO writes
 * through OpenEMR services — the demo flow that depends on the
 * chart updating after accept silently no-op'd. Task 3 wires
 * lab_pdf → procedure_order → procedure_report → procedure_result
 * with a W2_PROVENANCE marker (source_doc_id + bbox + quote_or_value)
 * stuffed into the comments column.
 *
 * Smoke flow:
 *   1. Upload a stub lab PDF — yields a pending_extraction row with
 *      multi-row extraction_json (Hemoglobin / WBC / Platelets).
 *   2. Click "Accept (write to chart)" inside the review modal.
 *   3. Capture the review.php?submit response via the postMessage
 *      detail (review.js's reliable channel).
 *   4. Assert the response carries `accept_db.ok=true` AND a
 *      result_ids[] of length ≥ 3 (one per stub field).
 *   5. Cleanup — verify the procedure_result rows we created are
 *      visible to the cleanup endpoint (the cleanup query joins
 *      procedure_result.document_id back to the test prefix). Asserts
 *      `deleted.procedure_result >= 3` so the smoke fails if Task 3
 *      regresses to a no-op.
 *
 * Stub mode is used so the test is hermetic — accept_db's own logic
 * is what's under test, not the VLM. The agent must be running with
 * EXTRACT_TEST_OVERRIDE=allow so the X-Extract-Mode: stub override
 * is honored.
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS_ROOT = join(HERE, 'screenshots');

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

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
    return `w2-accdb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-accdb-'));
    const path = join(dir, filename);
    writeFileSync(path, MINIMAL_PDF);
    return path;
}

function screenshotDir(testName: string): string {
    const dir = join(SHOTS_ROOT, testName.replace(/[^a-z0-9-]/gi, '-'));
    mkdirSync(dir, { recursive: true });
    return dir;
}

async function snap(page: Page, dir: string, stage: string): Promise<string> {
    const filename = `${String(Date.now()).slice(-6)}-${stage}.png`;
    const path = join(dir, filename);
    await page.screenshot({ path, fullPage: true });
    return path;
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
        () => {
            const el = document.getElementById('status-text');
            const txt = (el?.textContent ?? '').trim();
            return /^(In visit|Next|Manual|Active):/i.test(txt);
        },
        null,
        { timeout: 30_000 },
    );
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'stub', testToken: token };
    }, CLEANUP_TOKEN);
}

interface CleanupBody {
    status?: string;
    deleted?: {
        pending_extraction?: number;
        documents?: number;
        procedure_result?: number;
        procedure_report?: number;
        procedure_order?: number;
    };
    matched_doc_ids?: string[];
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

test('accept_db: lab_pdf writes procedure_order/report/result with provenance', async ({ page }) => {
    const dir = screenshotDir('accept-db-lab-pdf');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);
    await snap(page, dir, '01-panel-loaded');

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    let cleanupBody: CleanupBody = {};
    try {
        await Promise.all([
            page.waitForResponse(
                (r) => r.url().includes('/oe-module-clinical-copilot/public/upload.php')
                    && r.request().method() === 'POST',
                { timeout: 60_000 },
            ),
            page.setInputFiles('#w2-upload-input', fixturePath),
        ]);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });
        await snap(page, dir, '02-modal-open');

        // Capture the review.php?submit response via the postMessage
        // detail. Using the same channel the existing upload-flows
        // smoke uses; the iframe detaches the moment the modal closes,
        // so a page.waitForResponse race here is unreliable.
        const messagePromise = page.evaluate(
            () => new Promise<{ status: number; body: string }>((resolve) => {
                const handler = (ev: MessageEvent) => {
                    const data = ev.data as { type?: string; status?: number; body?: string };
                    if (data && data.type === 'w2-review-outcome') {
                        window.removeEventListener('message', handler);
                        resolve({ status: Number(data.status ?? 0), body: String(data.body ?? '') });
                    }
                };
                window.addEventListener('message', handler);
                setTimeout(() => {
                    window.removeEventListener('message', handler);
                    resolve({ status: 0, body: '__timeout__' });
                }, 30_000);
            }),
        );
        await frame.locator('.action.accept-db').click();
        const captured = await messagePromise;
        await snap(page, dir, '03-after-accept');

        expect(captured.status, 'review.php submit must return 200').toBe(200);
        const reply = JSON.parse(captured.body) as {
            status: string;
            action: string;
            accept_db?: { attempted?: boolean; ok?: boolean; reason?: string; order_id?: number; report_id?: number; result_ids?: number[] };
        };
        expect(reply.status).toBe('ok');
        expect(reply.action).toBe('accept_db');
        expect(reply.accept_db?.attempted,
            'review.php must DISPATCH to the accept_db writer').toBe(true);
        expect(reply.accept_db?.ok,
            `accept_db writer must succeed for lab_pdf. reason=${reply.accept_db?.reason ?? '(none)'}`).toBe(true);
        expect(reply.accept_db?.order_id,
            'accept_db must return the new procedure_order_id').toBeGreaterThan(0);
        expect(reply.accept_db?.report_id,
            'accept_db must return the new procedure_report_id').toBeGreaterThan(0);
        expect(Array.isArray(reply.accept_db?.result_ids) && reply.accept_db.result_ids.length >= 3,
            `accept_db must insert ≥ 3 procedure_result rows (stub yields 3 fields). got ${JSON.stringify(reply.accept_db?.result_ids)}`).toBe(true);
    } finally {
        cleanupBody = await cleanupByPrefix(page, prefix);
    }

    // Cleanup confirms the rows actually existed in the DB before
    // the test deleted them. A regression to "writes silently no-op"
    // would show 0 procedure_result rows here; a regression to "wrote
    // but missed cleanup" would leak rows on subsequent runs.
    expect(cleanupBody.deleted?.procedure_result ?? 0,
        `cleanup must delete ≥ 3 procedure_result rows (proves rows landed). cleanup=${JSON.stringify(cleanupBody.deleted)}`).toBeGreaterThanOrEqual(3);
    expect(cleanupBody.deleted?.procedure_report ?? 0,
        'cleanup must delete ≥ 1 procedure_report row').toBeGreaterThanOrEqual(1);
    expect(cleanupBody.deleted?.procedure_order ?? 0,
        'cleanup must delete ≥ 1 procedure_order row').toBeGreaterThanOrEqual(1);
});

test('accept_db: intake_form returns not_implemented (scoped)', async ({ page }) => {
    const dir = screenshotDir('accept-db-intake-todo');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);
    const fixturePath = writeFixturePdf(`${prefix}-intake.pdf`);

    try {
        // Override the doc_type via panel.js's drop handler — the upload
        // form picker isn't exposed in the panel UI; we set it client-
        // side. The simplest approach: call upload.php directly with
        // doc_type=intake_form, then open the review modal. We bypass
        // the file picker for this scoped test.
        const csrf = await page.evaluate(() => {
            const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
            return w.__COPILOT_CSRF_TOKEN__ ?? '';
        });
        const buf = Buffer.from(MINIMAL_PDF);
        const uploadResp = await page.request.post(
            '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php',
            {
                headers: {
                    'X-CSRF-Token': csrf,
                    'X-W2-Extract-Mode': 'stub',
                    'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
                },
                multipart: {
                    csrf_token_form: csrf,
                    patient_id: String(SEED_PATIENT_PID),
                    doc_type: 'intake_form',
                    file: { name: `${prefix}-intake.pdf`, mimeType: 'application/pdf', buffer: buf },
                },
            },
        );
        const uploadJson = await uploadResp.json() as {
            status: string;
            data?: { pending_id?: number; document_id?: string };
        };
        expect(uploadJson.status, 'upload.php must succeed').toBe('ok');
        const pendingId = uploadJson.data?.pending_id;
        expect(pendingId, 'pending_id must be present').toBeTruthy();

        // Submit accept_db directly (bypassing the modal) to verify
        // the dispatcher returns the not_implemented marker.
        const submitResp = await page.request.post(
            '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?submit=1',
            {
                form: {
                    pending_id: String(pendingId),
                    action: 'accept_db',
                },
            },
        );
        const submitJson = await submitResp.json() as {
            status: string;
            accept_db?: { ok?: boolean; reason?: string; detail?: string };
        };
        expect(submitJson.status).toBe('ok');
        expect(submitJson.accept_db?.ok,
            'intake_form must NOT silently report ok=true').toBe(false);
        expect(submitJson.accept_db?.reason,
            'intake_form must signal not_implemented').toBe('not_implemented');
    } finally {
        await cleanupByPrefix(page, prefix);
    }

    // No screenshot needed — this path doesn't open the modal.
    void dir;
});
