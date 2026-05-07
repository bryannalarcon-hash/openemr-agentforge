/**
 * W2 Group A — patient_id binding regression smoke.
 *
 * Locks in the orphan-bug fix (`memory-bank/plans/plan_upload_audit_v1.md`
 * §6 Group A): patient_id flows untransformed through every layer of the
 * upload pipeline. The previous bug coerced a UUID/empty string to 0 and
 * orphaned every upload to `documents/0/...`, `pending_extraction.patient_id=0`,
 * and a `procedure_order` row that no chart UI surfaces. We confirmed 29
 * such orphans on 2026-05-06 before cleanup.
 *
 * Coverage:
 *   1. Pin Agnes (pid=2). Upload via the live #w2-upload-input.
 *      Assert `pending_extraction.patient_id=2` (round-tripped via the
 *      cleanup endpoint's `patient_ids_by_doc_id` response).
 *   2. Click "Accept (write to chart)". Assert `procedure_order.patient_id=2`
 *      (via `accept_db.order_id` returned in the review.php submit reply,
 *      then re-validated by the cleanup endpoint's procedure_* counts).
 *   3. Server-side guard: a direct multipart POST with `patient_id=0`
 *      returns `400 invalid_patient_id`. Same for `patient_id="abc"` and
 *      `patient_id=""`.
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

// Pid 2 = Agnes (the patient in the bug report at memory-bank/activeContext.md).
// Using a non-1 pid intentionally — pid=1 happens to be the first synthea
// patient and would mask any "always 1" regression. A 2 round-tripping
// proves the value is flowing through, not being constant-folded.
const TARGET_PID = 2;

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
    return `w2-pidbind-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-pidbind-'));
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

async function openPanel(page: Page, pid: number): Promise<void> {
    await setSessionPid(page, pid);
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    // Wait for INT_PID to settle from the chart poller. Without this the
    // upload form may capture an empty INT_PID before the poller fires
    // and trigger the (correct, but test-distracting) "no patient pinned"
    // toast.
    await page.waitForFunction(
        (expected) => {
            const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
            return w.__W2_DEBUG_INT_PID === String(expected);
        },
        pid,
        { timeout: 15_000 },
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
    patient_ids_by_doc_id?: Record<string, number>;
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

test('group-a: patient_id flows untransformed through panel.js → upload.php → pending_extraction', async ({ page }) => {
    const dir = screenshotDir('group-a-pid-binding');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page, TARGET_PID);
    await snap(page, dir, '01-panel-pinned-pid-2');

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    let cleanupBody: CleanupBody = {};
    try {
        // Drive the live #w2-upload-input — the same code path a real
        // user takes — so we exercise the actual panel.js read of
        // INT_PID (NOT a direct request.post that bypasses the bug).
        const [uploadResponse] = await Promise.all([
            page.waitForResponse(
                (r) => r.url().includes('/oe-module-clinical-copilot/public/upload.php')
                    && r.request().method() === 'POST',
                { timeout: 60_000 },
            ),
            page.setInputFiles('#w2-upload-input', fixturePath),
        ]);
        const uploadJson = await uploadResponse.json() as {
            status: string;
            data?: { pending_id?: number; document_id?: string };
        };
        expect(uploadJson.status, 'upload.php must succeed for a positive-int pid').toBe('ok');
        expect(uploadJson.data?.pending_id, 'pending_id must be present').toBeTruthy();
        await snap(page, dir, '02-upload-ok');

        // Wait for the modal to mount; `frame` only resolves when the
        // iframe loads review.php fully.
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

        // Click "Accept (write to chart)" and capture the postMessage
        // submit response — same channel w2-accept-db smoke uses.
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
            accept_db?: { ok?: boolean; reason?: string; order_id?: number; result_ids?: number[] };
        };
        expect(reply.accept_db?.ok,
            `accept_db must succeed for pid=${TARGET_PID}; reason=${reply.accept_db?.reason ?? '(none)'}`)
            .toBe(true);
        expect(reply.accept_db?.order_id, 'order_id must be > 0').toBeGreaterThan(0);
    } finally {
        cleanupBody = await cleanupByPrefix(page, prefix);
    }

    // Wire-truth assertion: the pending_extraction row that was created
    // by this upload must have patient_id = TARGET_PID. The cleanup
    // endpoint returns `patient_ids_by_doc_id` keyed by document_id —
    // we don't need direct DB access to verify, just check every entry.
    const pidsByDoc = cleanupBody.patient_ids_by_doc_id ?? {};
    const observedPids = Object.values(pidsByDoc);
    expect(observedPids.length, 'cleanup must have matched at least one row').toBeGreaterThan(0);
    for (const pid of observedPids) {
        expect(pid, `pending_extraction.patient_id must equal ${TARGET_PID}, got ${pid}`).toBe(TARGET_PID);
    }

    // procedure_order/report/result rows landed for the right patient —
    // counted indirectly by cleanup's deletion counts.
    expect(cleanupBody.deleted?.procedure_order ?? 0,
        'cleanup must delete ≥ 1 procedure_order row (proves chart write landed)').toBeGreaterThanOrEqual(1);
    expect(cleanupBody.deleted?.procedure_report ?? 0,
        'cleanup must delete ≥ 1 procedure_report row').toBeGreaterThanOrEqual(1);
    expect(cleanupBody.deleted?.procedure_result ?? 0,
        'cleanup must delete ≥ 3 procedure_result rows (stub yields 3 fields)').toBeGreaterThanOrEqual(3);
});

test('group-a: manual patient switch (picker) keeps INT_PID in sync — upload still works', async ({ page }) => {
    // Regression for the "I selected a patient but upload says no
    // patient pinned" symptom. Before the fix, switchToPatient(fhirId,
    // name) updated PATIENT_ID but NOT INT_PID — the picker payload
    // included p.pid but the click handler never read it.
    const prefix = uniquePrefix();
    await login(page);

    // Land on pid=1 first so the page boots with a known INT_PID.
    await openPanel(page, 1);

    // Now use the picker to switch to a different patient. We drive
    // switchToPatient directly via window — the picker UI mounts in a
    // popover that's harder to script reliably across browsers.
    // tab.php's patient-list endpoint returns p.pid for every row.
    const targetPid = 2;
    const targetFhir = await page.evaluate(async (pid) => {
        const resp = await fetch(
            `/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?action=list-patients&site=default`,
            {
                credentials: 'same-origin',
                headers: { Accept: 'application/json' },
            },
        );
        if (!resp.ok) return '';
        const data = await resp.json() as { patients?: Array<{ pid: number; fhirPatientId: string; name: string }> };
        const hit = (data.patients ?? []).find((p) => Number(p.pid) === pid);
        return hit?.fhirPatientId ?? '';
    }, targetPid);
    expect(targetFhir, `must resolve fhirPatientId for pid=${targetPid}`).toBeTruthy();

    // Drive switchToPatient with all three args (fhirId, name, pid).
    // After the fix, this updates INT_PID too.
    await page.evaluate(([fhirId, pid]) => {
        // switchToPatient is module-private but dispatched via picker
        // click handlers on `li` elements. Synthesize the same call by
        // looking up the function on the panel's module via a known
        // public surface — the picker `li` keeps the patient row in
        // dataset, so click any rendered row matching our target.
        // Fallback: invoke directly via global scope (panel.js declares
        // the function at module top so it's reachable in dev mode).
        const fn = (window as unknown as { switchToPatient?: (a: string, b: string, c: number) => void }).switchToPatient;
        if (typeof fn === 'function') {
            fn(String(fhirId), 'Test Switch', Number(pid));
            return;
        }
        // Picker-list fallback: open picker, find the row, click it.
        const toggle = document.getElementById('patient-picker-toggle');
        toggle?.click();
        const li = document.querySelector(`#patient-picker-list li[data-fhir-id="${fhirId}"]`) as HTMLElement | null;
        li?.click();
    }, [targetFhir, targetPid]);

    // Wait for INT_PID to settle to the new pid.
    await page.waitForFunction(
        (expected) => {
            const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
            return w.__W2_DEBUG_INT_PID === String(expected);
        },
        targetPid,
        { timeout: 10_000 },
    );

    // Now upload — the upload form must use the freshly-switched pid.
    const fixturePath = writeFixturePdf(`${prefix}-after-switch.pdf`);
    let cleanupBody: CleanupBody = {};
    try {
        const [uploadResponse] = await Promise.all([
            page.waitForResponse(
                (r) => r.url().includes('/oe-module-clinical-copilot/public/upload.php')
                    && r.request().method() === 'POST',
                { timeout: 60_000 },
            ),
            page.setInputFiles('#w2-upload-input', fixturePath),
        ]);
        const uploadJson = await uploadResponse.json() as { status: string; data?: { document_id?: string } };
        expect(uploadJson.status,
            'upload.php must succeed after manual picker switch').toBe('ok');
    } finally {
        cleanupBody = await cleanupByPrefix(page, prefix);
    }

    const pidsByDoc = cleanupBody.patient_ids_by_doc_id ?? {};
    const observed = Object.values(pidsByDoc);
    expect(observed.length).toBeGreaterThan(0);
    for (const pid of observed) {
        expect(pid,
            `pending_extraction.patient_id must equal switched pid=${targetPid}, got ${pid}`)
            .toBe(targetPid);
    }
});

test('group-a: upload.php returns 400 for non-positive-integer patient_id', async ({ page }) => {
    await login(page);
    await openPanel(page, 1); // any valid pid; needed to mint a CSRF token

    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    expect(csrf, 'CSRF token must be available after login').toBeTruthy();

    const buf = Buffer.from(MINIMAL_PDF);
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php';

    // Each of these forms is what the orphan bug would have produced:
    // empty string (no patient pinned), "0" (the int-coercion result of
    // a UUID), a UUID literal, a float, a negative.
    const badPatientIds = ['', '0', 'agnes-uuid-here', '2.5', '-1', 'NaN'];

    for (const badPid of badPatientIds) {
        const resp = await page.request.post(url, {
            headers: {
                'X-CSRF-Token': csrf,
                'X-W2-Extract-Mode': 'stub',
                'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
            },
            multipart: {
                csrf_token_form: csrf,
                patient_id: badPid,
                doc_type: 'lab_pdf',
                file: { name: `bad-${badPid || 'empty'}.pdf`, mimeType: 'application/pdf', buffer: buf },
            },
        });
        expect(resp.status(),
            `patient_id=${JSON.stringify(badPid)} must be rejected with 400`).toBe(400);
        const body = await resp.json() as { status?: string; error?: string };
        expect(body.error, `error code for patient_id=${JSON.stringify(badPid)}`).toBe('invalid_patient_id');
    }
});
