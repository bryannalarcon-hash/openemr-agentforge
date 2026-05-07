/**
 * W2 Group D file-level — duplicate file detection regression smoke.
 *
 * Locks in the file-level dup check (`memory-bank/plans/plan_upload_audit_v1.md`
 * §6 Group D / N3.a). Same patient + same bytes → upload.php response
 * carries `data.dup_check.file` pointing at the previous import.
 *
 * Coverage:
 *   1. Upload a unique-bytes PDF for pid=1. Assert response has
 *      `data.dup_check.file === null` (or absent) — first import.
 *   2. Upload the SAME bytes (same hash) under a different filename.
 *      Assert response carries `data.dup_check.file.document_id` matching
 *      the first upload's document_id.
 *   3. Upload the same bytes under a DIFFERENT patient. Assert no dup
 *      flag — file-level matching is patient-scoped.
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

function uniquePrefix(): string {
    return `w2-dupfile-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** A minimal valid PDF whose bytes vary by the random tail so each
 *  test run gets a unique hash for the "first upload" baseline. */
function buildPdf(seed: string): Buffer {
    const body = [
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
    ].join('\n');
    return Buffer.from(body);
}

function writeFixture(filename: string, buf: Buffer): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-dupfile-'));
    const path = join(dir, filename);
    writeFileSync(path, buf);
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

async function uploadByApi(page: Page, opts: {
    patientId: number;
    filename: string;
    pdfBytes: Buffer;
}): Promise<{ document_id: string; pending_id: number; dup_check?: { file?: { document_id: number; name: string; date: string } | null } }> {
    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php';
    const resp = await page.request.post(url, {
        headers: {
            'X-CSRF-Token': csrf,
            'X-W2-Extract-Mode': 'stub',
            'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
        },
        multipart: {
            csrf_token_form: csrf,
            patient_id: String(opts.patientId),
            doc_type: 'lab_pdf',
            file: { name: opts.filename, mimeType: 'application/pdf', buffer: opts.pdfBytes },
        },
    });
    expect(resp.status(), 'upload.php must return 200 for valid input').toBe(200);
    const body = await resp.json() as {
        status: string;
        data?: {
            pending_id?: number;
            document_id?: string;
            dup_check?: { file?: { document_id: number; name: string; date: string } | null };
        };
    };
    expect(body.status).toBe('ok');
    return {
        document_id: String(body.data?.document_id ?? ''),
        pending_id: Number(body.data?.pending_id ?? 0),
        ...(body.data?.dup_check ? { dup_check: body.data.dup_check } : {}),
    };
}

test('group-d file-level: same bytes, same patient → dup_check.file populated', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, 1);

    // Open the panel briefly to mint a CSRF token.
    await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });

    const pdf = buildPdf(prefix);

    try {
        // 1. First upload — no dup expected.
        const first = await uploadByApi(page, {
            patientId: 1,
            filename: `${prefix}-original.pdf`,
            pdfBytes: pdf,
        });
        expect(first.dup_check?.file ?? null,
            'first upload must NOT report a duplicate').toBeNull();

        // 2. Same bytes, different filename, SAME patient → dup expected.
        const second = await uploadByApi(page, {
            patientId: 1,
            filename: `${prefix}-copy.pdf`,
            pdfBytes: pdf,
        });
        expect(second.dup_check?.file?.document_id,
            `second upload must report a dup pointing at first (${first.document_id})`)
            .toBe(Number(first.document_id));
        expect(String(second.dup_check?.file?.name ?? ''),
            'dup_check.file.name must carry the previous filename')
            .toBe(`${prefix}-original.pdf`);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('group-d file-level: same bytes, DIFFERENT patient → no dup flag', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);

    await setSessionPid(page, 1);
    await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });

    const pdf = buildPdf(prefix);

    try {
        const first = await uploadByApi(page, {
            patientId: 1,
            filename: `${prefix}-pid1.pdf`,
            pdfBytes: pdf,
        });
        expect(first.dup_check?.file ?? null,
            'pid=1 first upload must NOT report a dup').toBeNull();

        // Same bytes, different patient (pid=2). Must NOT be flagged.
        const second = await uploadByApi(page, {
            patientId: 2,
            filename: `${prefix}-pid2.pdf`,
            pdfBytes: pdf,
        });
        expect(second.dup_check?.file ?? null,
            'pid=2 upload of same bytes must NOT report a dup (patient-scoped check)')
            .toBeNull();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
