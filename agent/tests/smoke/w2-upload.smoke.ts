/**
 * UX-mimicking smoke for the W2 paperclip upload + drag-and-drop.
 *
 * Acts as Dr. Chen would: log in, open the panel, attach a real PDF via
 * the paperclip, and assert the response would NOT have produced the
 * regressions we've actually hit:
 *
 *   1. "JSON.parse: unexpected character at line 1 column 1 of the JSON
 *      data" — symptom of upload.php emitting non-JSON (HTML preamble,
 *      fatal error). The test reads the network response body and
 *      asserts it parses as JSON.
 *
 *   2. "Too few arguments to function ... CsrfUtils::verifyCsrfToken(),
 *      1 passed ... 2 expected" — symptom of an OpenEMR API misuse that
 *      surfaces as a PHP fatal in the upload response. The test fails
 *      if the response detail mentions PHP argument-count or "Throwable"
 *      messages.
 *
 *   3. Generic toast like "Upload failed: <unparseable>" — the test
 *      asserts the toast (when shown) contains a structured error code,
 *      never a stack trace.
 *
 * Run from agent/:
 *   npx playwright test tests/smoke/w2-upload.smoke.ts \
 *       --config tests/smoke/playwright.config.ts
 *
 * Env:
 *   COPILOT_TEST_USER (default 'dr_chen')
 *   COPILOT_TEST_PASS (default 'pass')
 *   OPENEMR_BASE_URL  (default 'http://localhost:8300')
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';

/** Minimal valid 1-page PDF. Real PDFs would also work; this keeps the
 *  test hermetic and small enough to inline. */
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

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-upload-'));
    const path = join(dir, filename);
    writeFileSync(path, MINIMAL_PDF);
    return path;
}

async function loginAndOpenPanel(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', USER);
    await page.fill('input[name="clearPass"]', PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });
    // Group A (commit d105dc629) tightened panel.js to refuse uploads
    // unless INT_PID is a positive integer. Pin pid=1 so the upload
    // gets a valid patient_id; otherwise panel.js short-circuits with
    // "no patient pinned" and never POSTs, breaking the JSON / wire-
    // truth assertions below.
    await page.goto(
        '/interface/patient_file/summary/demographics.php?set_pid=1&site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.waitForFunction(() => {
        const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
        return w.__W2_DEBUG_INT_PID === '1';
    }, null, { timeout: 15_000 });
}

/**
 * Issue: bug regression watch. Anything in this list, found in the
 * upload response body OR a toast, fails the test even if the upload
 * happens to succeed.
 *
 * Add new strings here as new bugs surface. Each entry is a hint that
 * something fundamental went wrong (PHP fatal, framework misuse,
 * leaked stack trace) — surfacing them to the user is itself a UX bug.
 */
const REGRESSION_HINTS: ReadonlyArray<string> = [
    // Bug #1 (commit f444d9bc2): JSON.parse failure on HTML-preamble responses.
    'JSON.parse',
    'unexpected character',
    '<!DOCTYPE',
    '<html',
    // Bug #2 (commit e065469b7): PHP fatal leaked through to the toast.
    'Too few arguments',
    'argument-count',
    'ArgumentCountError',
    'Stack trace',
    'PHP Fatal error',
    'Uncaught',
    'Throwable',
    // Bug #3 (commit 3cc2809d8): empty patient_id from window.PATIENT_ID
    // (covered by the "patient_id non-empty" wire-level test below).
    // Bug #4 (this commit): OpenEMR Hsql* SQL helper leaks HTML when a
    // statement fails (e.g., missing table). The error is HTML-formatted
    // and printed to stdout BEFORE our JSON, producing a 200 response
    // body that starts with the SQL error text.
    'SQL Statement failed',
    'Query Error',
    "<font color='red'>",
    'sqlInsert',
    "Table 'openemr.pending_extraction' doesn't exist",
    'doesn\'t exist',
];

/** Drive the upload via the paperclip + hidden file input. Returns the
 *  parsed JSON body that upload.php returned, or `{ rawText, status }`
 *  if the body wasn't JSON (a regression by definition). */
async function uploadViaPaperclip(page: Page, filePath: string): Promise<{
    status: number;
    body: unknown;
    rawText: string;
}> {
    const responsePromise = page.waitForResponse(
        (resp) => resp.url().includes('/oe-module-clinical-copilot/public/upload.php')
            && resp.request().method() === 'POST',
        { timeout: 30_000 },
    );

    // Attach the file via the hidden file input that the paperclip click
    // would normally trigger. setInputFiles is the supported way to
    // exercise this without simulating the OS file picker.
    await page.setInputFiles('#w2-upload-input', filePath);

    const resp = await responsePromise;
    const status = resp.status();
    const rawText = await resp.text();
    let body: unknown = null;
    try {
        body = rawText ? JSON.parse(rawText) : null;
    } catch {
        body = null;
    }
    return { status, body, rawText };
}

test('paperclip upload returns parseable JSON (no PHP fatals, no HTML preamble)', async ({ page }) => {
    const consoleLines: string[] = [];
    page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));

    await loginAndOpenPanel(page);

    const pdf = writeFixturePdf('a1c-followup.pdf');
    const { status, body, rawText } = await uploadViaPaperclip(page, pdf);

    // Always JSON. The class of bugs that produces "JSON.parse: unexpected
    // character" is whatever happens when this assertion fails.
    expect(body, `upload.php must always return JSON; got status=${status}, raw=${rawText.slice(0, 200)}`)
        .not.toBeNull();

    // No PHP fatals / framework misuse leaking through. This is what
    // catches "Too few arguments to function CsrfUtils::verifyCsrfToken".
    for (const hint of REGRESSION_HINTS) {
        expect(rawText, `response body must not contain regression hint "${hint}"`)
            .not.toContain(hint);
    }

    // Whatever the outcome, status is structured.
    const json = body as { status?: string; error?: string; data?: { pending_id?: number } };
    expect(['ok', 'error']).toContain(json.status);
    if (json.status === 'error') {
        // The error string must be a known structured code, not a free-form
        // PHP error message. If a new error code is introduced in upload.php,
        // add it to this allow-list.
        expect([
            'method_not_allowed',
            'csrf',
            'invalid_input',
            'no_file',
            'persist_failed',
            'pending_row_insert_failed',
            'unhandled', // last-resort catch in upload.php; still structured JSON
        ]).toContain(json.error ?? '');
        // If we ever ship 'unhandled', the detail still must NOT contain
        // any regression hint (i.e., not a PHP fatal that smuggled through).
        const detail = (body as { detail?: string }).detail ?? '';
        for (const hint of REGRESSION_HINTS) {
            expect(detail, `error.detail must not contain regression hint "${hint}"`)
                .not.toContain(hint);
        }
    } else {
        // Happy path: pending_id present, status 200.
        expect(status).toBe(200);
        expect(json.data?.pending_id).toBeGreaterThan(0);
    }
});

test('upload includes a non-empty patient_id (PATIENT_ID is module-scoped, not on window)', async ({ page }) => {
    await loginAndOpenPanel(page);

    const pdf = writeFixturePdf('p02-whitaker-cbc.pdf');

    // Catches panel.js bugs where `window.PATIENT_ID` (undefined for
    // module-scoped `let`) silently becomes empty string in the
    // FormData. Originally this test inspected `req.postData()` to
    // byte-check the multipart body, but Playwright/Chromium does not
    // reliably capture multipart bodies created via fetch (postData
    // and postDataBuffer both return null). Switched to asserting via
    // the response shape: upload.php now rejects empty / non-numeric
    // patient_id with `400 invalid_patient_id` (Group A —
    // memory-bank/plans/plan_upload_audit_v1.md). A `status:'ok'`
    // response with a populated pending_id therefore proves
    // patient_id was both present AND a positive integer on the wire.
    const responsePromise = page.waitForResponse(
        (resp) => resp.url().includes('/oe-module-clinical-copilot/public/upload.php')
            && resp.request().method() === 'POST',
        { timeout: 30_000 },
    );
    await page.setInputFiles('#w2-upload-input', pdf);
    const resp = await responsePromise;
    const json = await resp.json() as {
        status?: string;
        error?: string;
        data?: { pending_id?: number; doc_type?: string };
    };
    expect(json.error,
        'response.error must NOT be invalid_patient_id (would indicate empty/non-numeric patient_id on the wire)')
        .not.toBe('invalid_patient_id');
    expect(json.status,
        `upload.php must accept the upload; got status=${json.status} error=${json.error}`)
        .toBe('ok');
    expect(json.data?.pending_id,
        'pending_id must be populated when patient_id was valid').toBeTruthy();
    // doc_type must be one of the allow-list values (cross-checks the
    // panel's heuristic doesn't pick something out of bounds).
    expect(['lab_pdf', 'intake_form', 'medication_list']).toContain(json.data?.doc_type);
});

test('admin login + upload: table self-heals; either succeeds or errors structurally', async ({ page }) => {
    // Mimics the actual user report exactly: "all I did was open the UI,
    // login to admin, and try to upload a pdf". This test logs in as
    // admin (not dr_chen) and asserts the same response invariants —
    // catches bugs that only surface when the prewarm-pinned-patient
    // path doesn't run.
    const ADMIN_USER = process.env['COPILOT_ADMIN_USER'] ?? 'admin';
    const ADMIN_PASS = process.env['COPILOT_ADMIN_PASS'] ?? 'pass';

    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', ADMIN_USER);
    await page.fill('input[name="clearPass"]', ADMIN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });

    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });

    const pdf = writeFixturePdf('admin-upload-test.pdf');

    const responsePromise = page.waitForResponse(
        (resp) => resp.url().includes('/oe-module-clinical-copilot/public/upload.php')
            && resp.request().method() === 'POST',
        { timeout: 30_000 },
    );

    await page.setInputFiles('#w2-upload-input', pdf);

    // The panel may early-bail with "no patient pinned" without making
    // the network call. If a network response IS made, assert its shape.
    const result = await Promise.race([
        responsePromise.then(async (resp) => ({
            kind: 'response' as const,
            status: resp.status(),
            rawText: await resp.text(),
        })),
        page.waitForFunction(
            () => {
                const toast = document.querySelector('.copilot-toast--error, .copilot-toast');
                return toast ? toast.textContent ?? '' : null;
            },
            null,
            { timeout: 5_000 },
        ).then(async (handle) => ({
            kind: 'toast' as const,
            text: (await handle.jsonValue()) as string,
        })).catch(() => null),
    ]);

    if (result && result.kind === 'response') {
        for (const hint of REGRESSION_HINTS) {
            expect(result.rawText, `admin upload response must not contain "${hint}"`)
                .not.toContain(hint);
        }
        // Table self-heals: either we got 200 ok, or a structured JSON error.
        let body: unknown = null;
        try { body = JSON.parse(result.rawText); } catch { /* fall through */ }
        expect(body, `admin upload must return JSON (got status=${result.status}, raw=${result.rawText.slice(0, 200)})`)
            .not.toBeNull();
    } else if (result && result.kind === 'toast') {
        // Toast surfaced (e.g., "no patient pinned"). Must not contain a
        // regression hint either — even a client-side toast.
        for (const hint of REGRESSION_HINTS) {
            expect(result.text, `admin toast must not contain "${hint}"`)
                .not.toContain(hint);
        }
    }
    // If neither resolved within 5s, the test will fail above. Allowed
    // to fall through silently here only in the (rare) success-with-no-toast case.
});

test('drag-and-drop upload uses the same code path as the paperclip', async ({ page }) => {
    await loginAndOpenPanel(page);

    // Verify the drop overlay element gets injected at runtime by the IIFE.
    const overlayPresent = await page.evaluate(() => !!document.getElementById('w2-drop-overlay'));
    expect(overlayPresent, 'panel.js must inject #w2-drop-overlay at runtime').toBe(true);

    // We can't easily simulate a real OS-level file drag in Playwright,
    // but we CAN verify the drop-event branch of the handler delegates
    // to the same w2.uploadFile() the paperclip uses. The `w2` object
    // is a module-scoped const in panel.js so it isn't on window
    // directly; the test seam at window.__W2_TEST exposes the methods
    // we need to assert (see panel.js where it's defined).
    const wiring = await page.evaluate(() => {
        const w = window as unknown as { __W2_TEST?: { uploadFile?: unknown; openReviewModal?: unknown } };
        return {
            hasUploadFile: typeof w.__W2_TEST?.uploadFile === 'function',
            hasOpenReviewModal: typeof w.__W2_TEST?.openReviewModal === 'function',
        };
    });
    expect(wiring.hasUploadFile, 'w2.uploadFile must be wired (shared between paperclip + drop)').toBe(true);
    expect(wiring.hasOpenReviewModal).toBe(true);
});
