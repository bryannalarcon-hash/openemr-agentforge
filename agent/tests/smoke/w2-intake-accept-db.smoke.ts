/**
 * W2 Group E — intake_form accept_db regression smoke.
 *
 * Locks in `memory-bank/plans/plan_upload_audit_v1.md` §6 Group E (R6.b):
 * uploading an intake_form, clicking "Accept (write to chart)", and
 * confirming demographics land in `patient_data`, medications land in
 * `lists` with `type='medication'`, and allergies land in `lists` with
 * `type='allergy'`. Each lists row carries the `W2_PROVENANCE:` marker.
 *
 * Coverage:
 *   1. Stub-mode upload of an intake_form for SEED_PATIENT_PID.
 *      Capture the document_id.
 *   2. POST review.php?submit=1 with action=accept_db. Assert response
 *      carries `accept_db.ok=true`, plus medication_ids[] and allergy_ids[]
 *      populated, plus demographics_updated > 0.
 *   3. Cleanup endpoint reports `lists` rows deleted (proves they landed
 *      with the W2_PROVENANCE marker pointing at our document_id).
 *   4. Demographics are NOT cleaned by the test endpoint (intentional —
 *      they're upsert semantics on patient_data; the smoke seed isn't
 *      destructive). The test asserts the response shape, not the post-
 *      cleanup patient_data state.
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
    return `w2-intake-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    deleted?: { lists?: number; pending_extraction?: number; documents?: number };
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

test('group-e: intake_form accept_db writes demographics + medications + allergies', async ({ page }) => {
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

    let cleanupBody: CleanupBody = {};
    try {
        // Upload via direct multipart so the doc_type=intake_form override
        // doesn't depend on the panel's filename heuristic. Stub mode
        // returns the canned intake_form fixture (Sample Patient,
        // Metformin, Penicillin allergy — see pdf-extractor.ts).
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
        expect(uploadJson.status).toBe('ok');
        const pendingId = uploadJson.data?.pending_id;
        expect(pendingId, 'pending_id must be present').toBeTruthy();

        // accept_db submit — directly POST to review.php?submit=1.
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
            accept_db?: {
                ok?: boolean;
                reason?: string;
                demographics_updated?: number;
                medication_ids?: number[];
                allergy_ids?: number[];
            };
        };
        expect(submitJson.status).toBe('ok');
        expect(submitJson.accept_db?.ok,
            `accept_db must succeed for intake_form. reason=${submitJson.accept_db?.reason ?? '(none)'}`)
            .toBe(true);

        // Stub fixture has fname/lname/DOB/sex (4 fields).
        expect(submitJson.accept_db?.demographics_updated,
            'must update at least one demographic field').toBeGreaterThanOrEqual(1);

        // Stub fixture has 1 medication (Metformin) and 1 allergy (Penicillin).
        expect(Array.isArray(submitJson.accept_db?.medication_ids) && submitJson.accept_db.medication_ids.length >= 1,
            `must insert ≥ 1 medication row. got=${JSON.stringify(submitJson.accept_db?.medication_ids)}`).toBe(true);
        expect(Array.isArray(submitJson.accept_db?.allergy_ids) && submitJson.accept_db.allergy_ids.length >= 1,
            `must insert ≥ 1 allergy row. got=${JSON.stringify(submitJson.accept_db?.allergy_ids)}`).toBe(true);
    } finally {
        cleanupBody = await cleanupByPrefix(page, prefix);
    }

    // Cleanup confirms the lists rows actually existed in the DB. A
    // regression to "writes silently no-op" would show 0 lists rows
    // here even though accept_db.ok=true.
    expect(cleanupBody.deleted?.lists ?? 0,
        `cleanup must delete ≥ 2 lists rows (1 medication + 1 allergy). cleanup=${JSON.stringify(cleanupBody.deleted)}`)
        .toBeGreaterThanOrEqual(2);
});
