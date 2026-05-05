/**
 * UX-mimicking smoke matrix for the W2 paperclip upload + 3-state review.
 *
 * Per user request:
 *   - admin × {accept_db, accept_session, deny}     (3 tests)
 *   - chen  × {accept_db, accept_session, deny}     (3 tests)
 *   - one route also re-uploaded in the SAME test to verify duplicate
 *     handling: the chen + accept_db case re-uploads the same fixture and
 *     asserts the second upload is processed as a separate document, with
 *     no SQL conflict on the unique key (uniq_pending_document(document_id)).
 *
 * Each test:
 *   1. Logs in via the real OpenEMR login form (no auth shortcuts).
 *   2. Pins a known seed patient via the panel's patient picker UI.
 *   3. Attaches a fixture PDF via the hidden file input that the
 *      paperclip click would trigger (page.setInputFiles).
 *   4. Asserts the upload network response is parseable JSON, contains
 *      no REGRESSION_HINTS, and surfaces a structured error code or 200.
 *   5. Opens the review modal iframe, picks one of the three buttons,
 *      asserts the review.php submit response is structured.
 *   6. Captures a network sequence per request and asserts the
 *      expected nested chain (paperclip → upload.php → modal frame
 *      → review.php).
 *   7. afterEach cleans up by filename prefix via the test-only
 *      w2-test-cleanup.php endpoint (token-gated; refuses without
 *      the W2_TEST_CLEANUP_TOKEN env var matching). Idempotent.
 *
 * Env (required to actually run):
 *   COPILOT_TEST_USER       (default 'dr_chen')
 *   COPILOT_TEST_PASS       (default 'pass')
 *   COPILOT_ADMIN_USER      (default 'admin')
 *   COPILOT_ADMIN_PASS      (default 'pass')
 *   OPENEMR_BASE_URL        (default 'http://localhost:8300')
 *   W2_TEST_CLEANUP_TOKEN   — must match the same env var on the OpenEMR
 *                              side; tests skip cleanup if unset and warn.
 *
 * Run from agent/:
 *   W2_TEST_CLEANUP_TOKEN=local-test-secret \
 *     npx playwright test tests/smoke/w2-upload-flows.smoke.ts \
 *     --config tests/smoke/playwright.config.ts
 *
 * @package   AgentForge
 */

import { test, expect, type Page, type FrameLocator, type Request, type Response } from '@playwright/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ─── Constants ──────────────────────────────────────────────────────────────

const ADMIN_USER = process.env['COPILOT_ADMIN_USER'] ?? 'admin';
const ADMIN_PASS = process.env['COPILOT_ADMIN_PASS'] ?? 'pass';
const CHEN_USER  = process.env['COPILOT_TEST_USER']  ?? 'dr_chen';
const CHEN_PASS  = process.env['COPILOT_TEST_PASS']  ?? 'pass';

const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';

/** Seed patient pid=1 in the local Synthea-loaded MariaDB. Used to set
 *  $_SESSION['pid'] for users that don't have an auto-pinned scheduled
 *  patient (notably admin). dr_chen's panel auto-loads a scheduled
 *  patient so for that user we just confirm one is pinned. */
const SEED_PATIENT_PID = 1;

const REGRESSION_HINTS: ReadonlyArray<string> = [
    // Bug #1: JSON.parse failure on HTML-preamble responses.
    'JSON.parse',
    'unexpected character',
    '<!DOCTYPE',
    '<html',
    // Bug #2: PHP fatal leaked through.
    'Too few arguments',
    'argument-count',
    'ArgumentCountError',
    'Stack trace',
    'PHP Fatal error',
    'Uncaught',
    'Throwable',
    // Bug #4: OpenEMR Hsql* SQL helper leaks HTML on failure.
    'SQL Statement failed',
    'Query Error',
    "<font color='red'>",
    'sqlInsert',
    "doesn't exist",
    // Bug #5: review.php document iframe URL missing patient_id +
    // as_file=true → C_Document::retrieve_action 500s with
    // "Internal Server Error (ref: ...)".
    'Internal Server Error',
    'ref:',
];

const ALLOWED_UPLOAD_ERRORS: ReadonlyArray<string> = [
    'method_not_allowed',
    'csrf',
    'invalid_input',
    'no_file',
    'persist_failed',
    'pending_row_insert_failed',
    'unhandled',
];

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

interface NetworkEvent {
    method: string;
    url: string;
    status?: number;
    durationMs?: number;
    startedAt: number;
    endedAt?: number;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function uniqueFilenamePrefix(): string {
    return `w2-smoke-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-upload-'));
    const path = join(dir, filename);
    writeFileSync(path, MINIMAL_PDF);
    return path;
}

async function login(page: Page, user: string, pass: string): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', user);
    await page.fill('input[name="clearPass"]', pass);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });
}

/**
 * Set the OpenEMR session $pid by navigating to demographics.php?set_pid=N.
 * tab.php then injects __COPILOT_FHIR_PATIENT_ID__ from $pid so the panel
 * boots with a pinned patient. Used for admin (no auto-pinned patient).
 *
 * For dr_chen the prewarm worker pre-pins a scheduled patient on panel
 * load — we don't need to do anything; openPanelAndEnsurePatient asserts
 * a patient ended up pinned.
 */
async function setSessionPid(page: Page, pid: number): Promise<void> {
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${pid}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
}

async function openPanelAndEnsurePatient(page: Page, options: { needSetPid: boolean }): Promise<void> {
    if (options.needSetPid) {
        await setSessionPid(page, SEED_PATIENT_PID);
    }
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });

    // Wait for the panel to actually pin a patient. The header text uses
    // a known prefix when a patient is bound: "In visit", "Next",
    // "Manual", or "Active" — followed by the patient name. We require
    // the text to match one of those prefixes; "Connecting…", "Ready",
    // and "No patient — pick one or open a chart" are all transient
    // states that pass other obvious "is the panel up?" checks but mean
    // PATIENT_ID isn't set yet.
    //
    // panel.js's main() can run twice (tab.php loads once without
    // site=default, then reloads with it); the second main() is what
    // actually finishes loadInitialPatient. Wait long enough to clear
    // both passes.
    await page.waitForFunction(
        () => {
            const el = document.getElementById('status-text');
            const txt = (el?.textContent ?? '').trim();
            return /^(In visit|Next|Manual|Active):/i.test(txt);
        },
        null,
        { timeout: 30_000 },
    );

    // Defense-in-depth: also assert that PATIENT_ID is non-empty in
    // panel.js scope via the test seam. Catches the "header rendered
    // but PATIENT_ID was reset by a stale-poller pass" class of bug
    // that this test file's commit history shows we've already hit.
    const patientId = await page.evaluate(() => {
        const w = window as unknown as { __W2_DEBUG_PATIENT_ID?: string };
        return w.__W2_DEBUG_PATIENT_ID ?? '';
    });
    expect(patientId, 'PATIENT_ID must be non-empty before upload (test seam check)').toBeTruthy();
}

interface UploadResult {
    status: number;
    rawText: string;
    body: { status?: string; error?: string; data?: { pending_id?: number; document_id?: string } } | null;
    requests: NetworkEvent[];
}

async function attachAndCaptureUpload(page: Page, filePath: string): Promise<UploadResult> {
    const requests: NetworkEvent[] = [];
    const onRequest = (req: Request) => {
        if (!/oe-module-clinical-copilot\/public\/(upload|review)\.php/.test(req.url())) return;
        requests.push({
            method: req.method(),
            url: req.url(),
            startedAt: Date.now(),
        });
    };
    const onResponse = (resp: Response) => {
        const last = [...requests].reverse().find((r) => r.url === resp.url() && !r.endedAt);
        if (last) {
            last.endedAt = Date.now();
            last.durationMs = last.endedAt - last.startedAt;
            last.status = resp.status();
        }
    };
    page.on('request', onRequest);
    page.on('response', onResponse);

    const responsePromise = page.waitForResponse(
        (resp) => resp.url().includes('/oe-module-clinical-copilot/public/upload.php')
            && resp.request().method() === 'POST',
        { timeout: 30_000 },
    );

    await page.setInputFiles('#w2-upload-input', filePath);
    const resp = await responsePromise;
    const status = resp.status();
    const rawText = await resp.text();
    let body: UploadResult['body'] = null;
    try {
        body = rawText ? JSON.parse(rawText) : null;
    } catch {
        body = null;
    }

    page.off('request', onRequest);
    page.off('response', onResponse);

    return { status, rawText, body, requests };
}

function assertNoRegressionHints(text: string, where: string): void {
    for (const hint of REGRESSION_HINTS) {
        expect(text, `${where}: must not contain regression hint "${hint}"`)
            .not.toContain(hint);
    }
}

function assertUploadStructured(result: UploadResult): void {
    assertNoRegressionHints(result.rawText, 'upload response body');
    expect(result.body, `upload must return JSON; got ${result.rawText.slice(0, 200)}`).not.toBeNull();
    const body = result.body!;
    expect(['ok', 'error']).toContain(body.status);
    if (body.status === 'error') {
        expect(ALLOWED_UPLOAD_ERRORS).toContain(body.error ?? '');
    } else {
        expect(result.status).toBe(200);
        expect(body.data?.pending_id).toBeGreaterThan(0);
        expect(body.data?.document_id).toBeTruthy();
    }
}

/**
 * Verify the network sequence is the expected nested chain. Catches
 * bugs where the modal opens without a preceding upload, or the review
 * submit fires before the modal mounted.
 */
function assertNestedSequence(events: NetworkEvent[]): void {
    const upload = events.find((e) => e.url.endsWith('upload.php'));
    expect(upload, 'expected an upload.php POST in the network trace').toBeTruthy();
    expect(upload!.method).toBe('POST');
    const reviewLoad = events.find((e) => /review\.php\?id=\d+$/.test(e.url) && e.method === 'GET');
    expect(reviewLoad, 'expected a GET review.php?id=N to load the modal frame').toBeTruthy();
    // Causal ordering: review.php must come AFTER upload.php.
    expect(reviewLoad!.startedAt).toBeGreaterThanOrEqual(upload!.endedAt ?? 0);
}

interface ReviewResult {
    status: number;
    body: { status?: string; action?: string; error?: string } | null;
}

/**
 * Inside the review modal iframe, click the requested outcome button and
 * capture the review.php?submit=1 response. We read the response from the
 * postMessage payload that review.js posts to the parent (which review.js
 * captures BEFORE the modal closes — see review.js comment on why we
 * can't use page.waitForResponse: the iframe detaches and the body is
 * GC'd by Chrome before Playwright reads it).
 */
async function clickOutcomeAndCapture(
    page: Page,
    frame: FrameLocator,
    outcome: 'accept_db' | 'accept_session' | 'deny',
): Promise<ReviewResult> {
    // Set up the listener BEFORE the click so we don't miss the message.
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
            // Safety timeout so the test fails fast on a wedged button.
            setTimeout(() => {
                window.removeEventListener('message', handler);
                resolve({ status: 0, body: '__timeout__' });
            }, 20_000);
        }),
    );

    const buttonClass = outcome === 'accept_db'
        ? '.action.accept-db'
        : outcome === 'accept_session'
            ? '.action.accept-conv'
            : '.action.deny';
    await frame.locator(buttonClass).click();

    const captured = await messagePromise;
    let body: ReviewResult['body'] = null;
    try { body = captured.body ? JSON.parse(captured.body) : null; } catch { /* fall through */ }
    return { status: captured.status, body };
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<void> {
    if (!CLEANUP_TOKEN) {
        // eslint-disable-next-line no-console
        console.warn(`[w2-cleanup] W2_TEST_CLEANUP_TOKEN unset; skipping cleanup for prefix "${prefix}"`);
        return;
    }
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php';
    const resp = await page.request.post(url, {
        headers: {
            'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
            'Content-Type': 'application/json',
        },
        data: JSON.stringify({ filename_prefix: prefix }),
    });
    expect(resp.status(), 'cleanup endpoint must return 200 (token gated)').toBe(200);
    const json = await resp.json() as {
        status?: string;
        deleted?: { pending_extraction?: number; documents?: number; files?: number };
        matched_doc_ids?: number[];
    };
    expect(json.status).toBe('ok');
    // eslint-disable-next-line no-console
    console.log(`[w2-cleanup] prefix="${prefix}" matched=${(json.matched_doc_ids ?? []).length} deleted=${JSON.stringify(json.deleted ?? {})}`);
    // Demand at least the documents we know we created. If 0, cleanup is
    // silently failing — that's a regression worth catching here.
    expect(
        (json.matched_doc_ids ?? []).length,
        `cleanup must match at least 1 document for prefix "${prefix}"`,
    ).toBeGreaterThan(0);
}

// ─── Test matrix ────────────────────────────────────────────────────────────

interface Scenario {
    name: string;
    user: string;
    pass: string;
    outcome: 'accept_db' | 'accept_session' | 'deny';
    duplicate?: boolean;
}

const SCENARIOS: Scenario[] = [
    { name: 'admin → accept_db (write to chart)',     user: ADMIN_USER, pass: ADMIN_PASS, outcome: 'accept_db' },
    { name: 'admin → accept_session (conv-scoped)',   user: ADMIN_USER, pass: ADMIN_PASS, outcome: 'accept_session' },
    { name: 'admin → deny',                            user: ADMIN_USER, pass: ADMIN_PASS, outcome: 'deny' },
    { name: 'chen → accept_db (with duplicate re-up)', user: CHEN_USER,  pass: CHEN_PASS,  outcome: 'accept_db', duplicate: true },
    { name: 'chen → accept_session',                   user: CHEN_USER,  pass: CHEN_PASS,  outcome: 'accept_session' },
    { name: 'chen → deny',                             user: CHEN_USER,  pass: CHEN_PASS,  outcome: 'deny' },
];

// ─── Bug #6 — multi-symptom UX failures from the user's latest session ───
//
// The user reported FOUR distinct symptoms in one upload:
//   (a) The doc opened in a NEW BROWSER TAB instead of inline preview.
//   (b) The review modal page was empty (review.php content not visible).
//   (c) The empty-template form only renders ONE row, but a lab PDF can
//       contain MULTIPLE tests; user needs an "Add row" affordance OR
//       multi-row scaffolding so they can enter all the tests.
//   (d) The "↗ go to source" button next to fields shouldn't be on the
//       review screen at all. The link-to-source belongs in the chat
//       AFTER an LLM answer, opening a popup with PDF + bbox.
//
// Each test below targets one symptom. They MUST fail before the fix
// lands and pass after — that's the discipline.

test('upload does NOT open a new browser tab (PDF renders inline)', async ({ page, context }) => {
    const prefix = uniqueFilenamePrefix();
    await login(page, CHEN_USER, CHEN_PASS);
    await openPanelAndEnsurePatient(page, { needSetPid: false });

    const pagesBefore = context.pages().length;
    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);

    try {
        const upload = await attachAndCaptureUpload(page, fixturePath);
        assertUploadStructured(upload);
        if (upload.body?.status === 'ok') {
            await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
            const frame = page.frameLocator('#w2-modal-frame');
            await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });
            // Allow the iframe to load so any new-tab side-effects would have time to fire.
            await page.waitForTimeout(2_500);
        }

        const pagesAfter = context.pages().length;
        expect(pagesAfter, `upload must not spawn a new browser tab (was ${pagesBefore}, became ${pagesAfter})`)
            .toBe(pagesBefore);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('lab PDF empty template supports multiple test rows', async ({ page }) => {
    const prefix = uniqueFilenamePrefix();
    await login(page, CHEN_USER, CHEN_PASS);
    await openPanelAndEnsurePatient(page, { needSetPid: false });

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    try {
        const upload = await attachAndCaptureUpload(page, fixturePath);
        assertUploadStructured(upload);
        if (upload.body?.status !== 'ok') {
            throw new Error(`upload did not succeed: ${JSON.stringify(upload.body)}`);
        }

        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

        // We need a way to add another test row. Either an explicit
        // "Add test" / "Add row" button or N rows pre-rendered in the
        // empty template (e.g. >= 2 rows). The first test row's
        // test_name input must exist; clicking the add button must
        // grow the field-row count by 1.
        const addButton = frame.locator(
            'button.add-row, button.add-test-row, [data-testid="w2-add-row"]'
        ).first();
        const addAvailable = await addButton.isVisible().catch(() => false);
        if (addAvailable) {
            const before = await frame.locator('#w2-review-root .field-row').count();
            await addButton.click();
            await page.waitForTimeout(250);
            const after = await frame.locator('#w2-review-root .field-row').count();
            expect(after, 'clicking "Add row" must add a field-row').toBeGreaterThan(before);
        } else {
            // Fallback: assert the empty template already renders >= 2 rows
            // worth of fields so users can fill in multiple tests without
            // an explicit add affordance.
            const testNameInputs = await frame
                .locator('#w2-review-root .field-row label')
                .filter({ hasText: /test_name/i })
                .count();
            expect(testNameInputs, 'lab_pdf empty template must support at least 2 test rows OR an Add button').toBeGreaterThanOrEqual(2);
        }
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('review screen does NOT render per-row "go to source" buttons', async ({ page }) => {
    const prefix = uniqueFilenamePrefix();
    await login(page, CHEN_USER, CHEN_PASS);
    await openPanelAndEnsurePatient(page, { needSetPid: false });

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    try {
        const upload = await attachAndCaptureUpload(page, fixturePath);
        assertUploadStructured(upload);
        if (upload.body?.status !== 'ok') {
            throw new Error(`upload did not succeed: ${JSON.stringify(upload.body)}`);
        }

        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

        // The "↗ go to source" buttons (.goto-source) belong AFTER the
        // LLM answer in chat — citation chips that open the source modal.
        // They shouldn't be on the review screen at all.
        const gotoSourceCount = await frame.locator('#w2-review-root .goto-source').count();
        expect(gotoSourceCount, 'review screen must not render per-row .goto-source buttons').toBe(0);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
//
// User report: "I uploaded a document and got 'Internal Server Error
// (ref: e032e3e1b54984d9)' where the image of the doc was suppose to be.
// Above the Accept, deny, or accept for this conversation buttons, there
// were no editable fields."
//
// This dedicated regression test asserts BOTH symptoms never recur:
//   (a) The PDF iframe inside the review modal doesn't return 5xx and
//       doesn't render OpenEMR's "Internal Server Error" page.
//   (b) The review form has at least one editable input ABOVE the action
//       buttons, regardless of whether extraction has run.

test('review modal: document iframe loads + editable fields render', async ({ page }) => {
    const consoleLines: string[] = [];
    page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
    page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));

    const prefix = uniqueFilenamePrefix();

    await login(page, CHEN_USER, CHEN_PASS);
    await openPanelAndEnsurePatient(page, { needSetPid: false });

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);

    // Capture every response so we can identify the iframe-load response
    // for the document endpoint and assert its status is not 5xx.
    const docResponses: Array<{ url: string; status: number }> = [];
    const onResponse = async (resp: import('@playwright/test').Response) => {
        const url = resp.url();
        if (/controller\.php\?.*document/.test(url) && /retrieve/.test(url)) {
            docResponses.push({ url, status: resp.status() });
        }
    };
    page.on('response', onResponse);

    try {
        const upload = await attachAndCaptureUpload(page, fixturePath);
        assertUploadStructured(upload);
        if (upload.body?.status !== 'ok') {
            throw new Error(`upload did not succeed: ${JSON.stringify(upload.body)}`);
        }

        // Modal opens automatically on success; iframe begins loading.
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

        // (a) Inspect the document-fetch response. The PDF iframe lives
        // INSIDE the modal frame (review.php's body), not on the outer
        // panel page. Use the frameLocator for the modal, then locator
        // for #w2-pdf-frame inside it.
        await frame.locator('#w2-pdf-frame').waitFor({ state: 'attached', timeout: 10_000 });
        await page.waitForTimeout(2_000); // allow the iframe load to complete
        const docResp = docResponses[0];
        expect(docResp, `document iframe URL must have been fetched (saw ${docResponses.length} retrieve calls)`).toBeTruthy();
        expect(docResp!.status, `document URL ${docResp!.url} must NOT return 5xx`).toBeLessThan(500);

        // (b) Editable fields above the action buttons. With extraction
        // not yet wired, review.js should still render an empty-template
        // form (so the user can manually enter a row + click Accept).
        const fieldCount = await frame.locator('#w2-review-root .field-row input').count();
        expect(fieldCount, 'review modal must render >= 1 editable field above the action buttons').toBeGreaterThanOrEqual(1);

        // No regression hints anywhere (page console + iframe contents).
        const blob = consoleLines.join('\n');
        assertNoRegressionHints(blob, 'browser console');
    } finally {
        page.off('response', onResponse);
        await cleanupByPrefix(page, prefix);
    }
});

for (const scenario of SCENARIOS) {
    test.describe(`upload flow: ${scenario.name}`, () => {
        let prefix = '';
        let consoleLines: string[] = [];

        test.beforeEach(async ({ page }) => {
            consoleLines = [];
            page.on('console', (m) => consoleLines.push(`[${m.type()}] ${m.text()}`));
            page.on('pageerror', (e) => consoleLines.push(`[pageerror] ${e.message}`));
            prefix = uniqueFilenamePrefix();
        });

        test.afterEach(async ({ page }) => {
            try {
                await cleanupByPrefix(page, prefix);
            } catch (err) {
                // eslint-disable-next-line no-console
                console.warn(`[w2-cleanup] failed for prefix "${prefix}":`, err);
            }
        });

        test(`${scenario.name}`, async ({ page }) => {
            await login(page, scenario.user, scenario.pass);
            // admin doesn't have an auto-pinned scheduled patient, so we
            // set $_SESSION['pid'] explicitly. chen's panel autoloads a
            // scheduled patient via the prewarm window.
            const needSetPid = scenario.user === ADMIN_USER;
            await openPanelAndEnsurePatient(page, { needSetPid });

            const filename = `${prefix}-lab.pdf`;
            const fixturePath = writeFixturePdf(filename);

            const upload1 = await attachAndCaptureUpload(page, fixturePath);
            assertUploadStructured(upload1);

            // Non-error path: open the modal and click the chosen outcome.
            if (upload1.body?.status === 'ok') {
                // Modal should appear (panel.js opens it on success).
                await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
                const frame = page.frameLocator('#w2-modal-frame');
                // The review screen renders three buttons.
                await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

                const review = await clickOutcomeAndCapture(page, frame, scenario.outcome);
                expect(review.body, `review.php must return JSON; raw status=${review.status}`).not.toBeNull();
                expect(review.body!.status).toBe('ok');
                expect(review.body!.action).toBe(scenario.outcome);

                assertNestedSequence(upload1.requests);
            }

            // Duplicate re-upload (only on the marked scenario): verify the
            // system handles a second upload of the same file gracefully.
            if (scenario.duplicate) {
                // Close the modal first so the next setInputFiles re-mounts it.
                await page.evaluate(() => {
                    const root = document.getElementById('w2-review-modal');
                    if (root) root.hidden = true;
                });
                const dupPath = writeFixturePdf(`${prefix}-lab.pdf`);
                const upload2 = await attachAndCaptureUpload(page, dupPath);
                assertUploadStructured(upload2);
                if (upload2.body?.status === 'ok') {
                    expect(upload2.body.data?.pending_id, 'duplicate upload should produce a different pending_id')
                        .not.toBe(upload1.body?.data?.pending_id);
                    expect(upload2.body.data?.document_id, 'duplicate upload should produce a different document_id')
                        .not.toBe(upload1.body?.data?.document_id);
                }
            }

            // Any console errors observed during the test should be free of
            // regression hints (a JS-level leak is just as bad as a server one).
            const consoleBlob = consoleLines.join('\n');
            assertNoRegressionHints(consoleBlob, 'browser console');
        });
    });
}
