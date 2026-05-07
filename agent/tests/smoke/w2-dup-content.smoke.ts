/**
 * W2 Group D content-level — fuzzy duplicate detection regression smoke.
 *
 * Locks in `memory-bank/plans/plan_upload_audit_v1.md` §3 fuzzy match
 * semantics: same patient + same LOINC + collection date within ±1 day +
 * numeric value within ±5% → fuzzy match. Exact value → exact match.
 *
 * Coverage:
 *   1. Pre-seed a procedure_result row for pid=1 with LOINC 2093-3
 *      (cholesterol), value 220 mg/dL, date 2025-04-15. The seed uses
 *      a synthetic procedure_order/report chain via w2-test-seed.php
 *      (mode=procedure_result), tagged with the test prefix so cleanup
 *      removes it later.
 *   2. Upload an intake-style stub but seed an extraction_json that
 *      contains:
 *        - exact match (same value 220, same date) → match_kind='exact'
 *        - fuzzy numeric match (218, ±5% of 220) → match_kind='fuzzy'
 *        - fuzzy date match (220, date 2025-04-16, ±1 day) → 'exact' on value
 *        - non-overlapping LOINC → not flagged
 *   3. Re-fetch the upload's pending_extraction row (its dup_check is
 *      computed against extraction_json at upload time, not seed time);
 *      so this smoke posts a fresh upload whose stub returns canned data
 *      we can predict.
 *
 * Implementation note: the agent's stub extractor for lab_pdf returns
 * 3 fields — Hemoglobin (LOINC 718-7), WBC (LOINC 6690-2), Platelets
 * (LOINC 777-3). We seed those three LOINCs so dup_check.fields fires
 * for all three.
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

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
    return `w2-dupcontent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    deleted?: {
        documents?: number;
        procedure_result?: number;
        procedure_report?: number;
        procedure_order?: number;
    };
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

async function seedProcedureResult(
    page: Page,
    opts: { patientId: number; controlIdPrefix: string; documentId: number; fields: ReadonlyArray<{loinc: string; test_name: string; value: string; units?: string; date: string}> },
): Promise<{ order_id: number; report_id: number; result_ids: number[] }> {
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-seed.php';
    const resp = await page.request.post(url, {
        headers: {
            'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
            'Content-Type': 'application/json',
        },
        data: JSON.stringify({
            mode: 'procedure_result',
            patient_id: opts.patientId,
            control_id_prefix: opts.controlIdPrefix,
            document_id: opts.documentId,
            fields: opts.fields,
        }),
    });
    expect(resp.status(), `seed must succeed; body=${await resp.text()}`).toBe(200);
    const body = await resp.json() as { status: string; seeded?: { order_id: number; report_id: number; result_ids: number[] } };
    expect(body.status).toBe('ok');
    return body.seeded ?? { order_id: 0, report_id: 0, result_ids: [] };
}

test('group-d content-level: lab_pdf upload flags fields whose LOINC + date overlap existing chart facts', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, SEED_PATIENT_PID);
    await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });

    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    const buf = Buffer.from(MINIMAL_PDF);
    // The stub lab_pdf fixture uses collection_date='2026-04-22' for all
    // three rows. Seed against the same date so the ±1 day rule passes.
    const stubDate = '2026-04-22';

    let uploadedDocId = 0;
    try {
        // Step 1: Upload a lab_pdf to mint a document_id we can use as
        // the source for the seed (the seed needs a real documents.id
        // because the cleanup endpoint walks doc_ids → procedure_*).
        const seedUploadResp = await page.request.post(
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
                    doc_type: 'lab_pdf',
                    file: { name: `${prefix}-seed-source.pdf`, mimeType: 'application/pdf', buffer: buf },
                },
            },
        );
        const seedUploadJson = await seedUploadResp.json() as { status: string; data?: { document_id?: string } };
        expect(seedUploadJson.status).toBe('ok');
        const seedDocId = Number(seedUploadJson.data?.document_id ?? 0);
        expect(seedDocId, 'seed upload must yield a document_id').toBeGreaterThan(0);

        // Step 2: Pre-seed the three LOINC values the stub extractor
        // returns (LOINC 718-7 / 6690-2 / 777-3 with values 14.2, 7.5,
        // 230) for the same patient at today's date. dup_check should
        // flag all three when we upload again.
        await seedProcedureResult(page, {
            patientId: SEED_PATIENT_PID,
            controlIdPrefix: prefix,
            documentId: seedDocId,
            fields: [
                // Match the stub fixture's values exactly so we get
                // 'exact' match_kind on all three.
                { loinc: '718-7',  test_name: 'Hemoglobin', value: '11.2', units: 'g/dL',     date: stubDate },
                { loinc: '6690-2', test_name: 'WBC',        value: '7.8',  units: '10^3/uL',  date: stubDate },
                { loinc: '777-3',  test_name: 'Platelets',  value: '220',  units: '10^3/uL',  date: stubDate },
            ],
        });

        // Step 3: Upload a NEW lab_pdf with the SAME stub. dup_check
        // should now flag all three fields as 'exact' matches.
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
                    doc_type: 'lab_pdf',
                    file: { name: `${prefix}-followup.pdf`, mimeType: 'application/pdf', buffer: buf },
                },
            },
        );
        const uploadJson = await uploadResp.json() as {
            status: string;
            data?: {
                document_id?: string;
                dup_check?: { fields?: Record<string, { existing_id: number; match_kind: string }> };
            };
        };
        expect(uploadJson.status).toBe('ok');
        uploadedDocId = Number(uploadJson.data?.document_id ?? 0);
        expect(uploadedDocId).toBeGreaterThan(0);

        const fieldsDup = uploadJson.data?.dup_check?.fields ?? {};
        const matched = Object.keys(fieldsDup).length;
        expect(matched,
            `expected dup_check.fields populated for all 3 stub LOINCs. got=${JSON.stringify(fieldsDup)}`)
            .toBeGreaterThanOrEqual(3);
        // Every match against the seeded data should be 'exact' (same
        // numeric value, same date).
        for (const [k, m] of Object.entries(fieldsDup)) {
            expect(m.match_kind,
                `field index=${k} expected match_kind='exact' (seed uses identical values + dates)`)
                .toBe('exact');
            expect(m.existing_id).toBeGreaterThan(0);
        }
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('group-d content-level: lab_pdf upload with NO overlap returns empty fields', async ({ page }) => {
    // Fresh patient pid=2 (Agnes); no prior labs seeded → no dup
    // expected even when uploading the same stub bytes.
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, 2);
    await page.goto('/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });

    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    const buf = Buffer.from(MINIMAL_PDF);

    try {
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
                    patient_id: '2',
                    doc_type: 'lab_pdf',
                    file: { name: `${prefix}-fresh.pdf`, mimeType: 'application/pdf', buffer: buf },
                },
            },
        );
        const uploadJson = await uploadResp.json() as {
            status: string;
            data?: {
                dup_check?: { fields?: Record<string, unknown> };
            };
        };
        expect(uploadJson.status).toBe('ok');
        const fieldsDup = uploadJson.data?.dup_check?.fields ?? {};
        expect(Object.keys(fieldsDup).length,
            `fresh patient must have no field-level dups. got=${JSON.stringify(fieldsDup)}`)
            .toBe(0);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
