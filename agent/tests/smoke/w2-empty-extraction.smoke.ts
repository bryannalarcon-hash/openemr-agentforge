/**
 * W2 — empty-extraction handling regression smoke.
 *
 * Reproduces the user-reported bug that the prior `fail`-mode tests
 * MISSED: in production the user uploads multiple PDFs, real Anthropic
 * VLM returns HTTP 200 (success) but with valid-shape EMPTY data
 * (`fields: []` for lab_pdf, all-empty demographics + zero meds + zero
 * allergies for intake_form). The schema validator accepts empty
 * arrays so the response slips through as "successful extraction" —
 * review modal shows empty forms, no warning, no toast. Symptom: "I
 * uploaded 3 docs and only 1 has extracted fields."
 *
 * The earlier `fail` mode (HTTP 502) didn't reproduce this because
 * upload.php was already catching HTTP errors. The user's path
 * is HTTP 200 with empty data — schema-valid but useless.
 *
 * Coverage:
 *   1. Drop 3 files in `empty` mode (X-Extract-Mode: empty, gated on
 *      EXTRACT_TEST_OVERRIDE=allow). Every /extract returns 200 with
 *      `fields: []`.
 *   2. Assert ONE persistent summary toast names every uploaded file.
 *      Without the fix, the upload looks "successful" and no toast
 *      fires.
 *   3. Re-upload the same file. Assert dup_check.file is NOT set
 *      (the prior empty extraction shouldn't trip the dup-check —
 *      nothing usable was actually imported).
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
    return `w2-empty-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    const dir = mkdtempSync(join(tmpdir(), 'w2-empty-'));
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

async function openPanelInEmptyMode(page: Page): Promise<void> {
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
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'non_json', testToken: token };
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

test('empty-extraction: 3-file batch where every extraction returns 200 with empty fields shows persistent summary toast', async ({ page }) => {
    // The user-reported failure mode: real Anthropic VLM returns 200
    // with `fields: []` (or all-empty demographics for intake). Schema
    // validates so upload.php sees ok=true and stores extraction_json
    // — review modal then shows empty forms with no warning. The user
    // sees "only 1 of N has extracted fields" and assumes a bug.
    const prefix = uniquePrefix();
    await login(page);
    await openPanelInEmptyMode(page);

    const paths = writeFixtureBatch(prefix, 3);
    const expectedFilenames = paths.map((p) => p.split('/').pop() ?? '');

    try {
        await page.setInputFiles('#w2-upload-input', paths);

        // The summary toast must surface the fact that 3 of 3 files
        // landed empty extractions. Without the fix, no toast fires —
        // upload.php considers an empty-but-valid response as success
        // and never sets extract.warning.
        await page.waitForSelector('[data-testid="error-toast-persistent"]', { timeout: 60_000 });
        const toasts = await page.locator('[data-testid="error-toast-persistent"]').all();
        expect(toasts.length, 'must render exactly one persistent summary toast').toBe(1);
        const toastText = await toasts[0].textContent();
        for (const fn of expectedFilenames) {
            expect(toastText,
                `summary toast must name each empty-extraction file. missing="${fn}"`)
                .toContain(fn);
        }
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('empty-extraction: re-uploading after an empty prior extraction does NOT flag dup', async ({ page }) => {
    // Companion to the above: when the empty-extraction batch leaves
    // pending_extraction rows with extraction_json='{...empty...}',
    // a retry of the same bytes used to trip the file-level dup
    // check (bug-#2 from the user's report). The fix: dup_check.php
    // also excludes rows whose extraction is empty/skeletal, not
    // just rows with NULL extraction_json.
    const prefix = uniquePrefix();
    await login(page);
    await openPanelInEmptyMode(page);

    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    const buf = buildPdf(prefix);
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php';
    const headers = {
        'X-CSRF-Token': csrf,
        'X-W2-Extract-Mode': 'non_json',
        'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
    };

    try {
        // First upload — empty extraction lands.
        const first = await page.request.post(url, {
            headers,
            multipart: {
                csrf_token_form: csrf,
                patient_id: String(SEED_PATIENT_PID),
                doc_type: 'lab_pdf',
                file: { name: `${prefix}-attempt1.pdf`, mimeType: 'application/pdf', buffer: buf },
            },
        });
        const firstJson = await first.json() as { status: string; data?: { document_id?: string } };
        expect(firstJson.status).toBe('ok');

        // Re-upload same bytes. dup_check.file MUST be null because
        // the prior upload's extraction was effectively empty.
        const second = await page.request.post(url, {
            headers,
            multipart: {
                csrf_token_form: csrf,
                patient_id: String(SEED_PATIENT_PID),
                doc_type: 'lab_pdf',
                file: { name: `${prefix}-attempt2.pdf`, mimeType: 'application/pdf', buffer: buf },
            },
        });
        const secondJson = await second.json() as {
            status: string;
            data?: { dup_check?: { file?: { document_id?: number } | null } };
        };
        expect(secondJson.status).toBe('ok');
        const fileDup = secondJson.data?.dup_check?.file ?? null;
        expect(fileDup,
            `expected no dup flag after an empty prior extraction. got=${JSON.stringify(fileDup)}`)
            .toBeNull();
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
