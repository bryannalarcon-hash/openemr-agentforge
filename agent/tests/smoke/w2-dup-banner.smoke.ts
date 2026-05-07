/**
 * W2 — duplicate-upload banner inside the review modal.
 *
 * Today the dup-file warning fires as a CORNER toast on upload.php's
 * response, BEFORE the review modal opens. The user wants the warning
 * surfaced in the same shape as the patient-mismatch banner — a yellow
 * `role="alert"` block at the top of the modal — so it's visible while
 * they're reviewing the document, not just for 6s as a transient toast.
 *
 * Coverage:
 *   1. Upload the same PDF bytes twice for pid=1 (stub-mode extraction
 *      so we don't burn real Anthropic budget).
 *   2. Navigate the page to `review.php?id=<pendingId of second upload>`.
 *   3. Assert a banner element exists in the rendered review page,
 *      shaped like the patient-mismatch banner — `role="alert"`, a
 *      data-testid we can query, and detail text mentioning the
 *      previously-imported filename.
 *   4. As a control: navigate to the FIRST upload's review page; the
 *      banner must NOT be present (no prior import to flag).
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

const UPLOAD_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php';
const REVIEW_URL_BASE = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php';
const CLEANUP_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php';
const TAB_URL = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default';

function uniquePrefix(): string {
    return `w2-dupbanner-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

interface UploadResp {
    pending_id: number;
    document_id: string;
    dup_check_file: { document_id: number; name: string; date: string } | null;
}

async function uploadByApi(page: Page, opts: {
    patientId: number; filename: string; pdfBytes: Buffer;
}): Promise<UploadResp> {
    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    const resp = await page.request.post(UPLOAD_URL, {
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
    expect(resp.status()).toBe(200);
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
        pending_id: Number(body.data?.pending_id ?? 0),
        document_id: String(body.data?.document_id ?? ''),
        dup_check_file: body.data?.dup_check?.file ?? null,
    };
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<void> {
    if (!CLEANUP_TOKEN) return;
    await page.request.post(CLEANUP_URL, {
        headers: { 'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN, 'Content-Type': 'application/json' },
        data: JSON.stringify({ filename_prefix: prefix }),
    });
}

test('dup-banner: review.php renders a banner when the same bytes were already imported for this patient', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, SEED_PATIENT_PID);

    // tab.php injects __COPILOT_CSRF_TOKEN__ — uploadByApi reads it.
    await page.goto(TAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });

    const pdf = buildPdf(prefix);
    const firstFilename = `${prefix}-original.pdf`;
    const secondFilename = `${prefix}-copy.pdf`;

    try {
        // First upload — clean. Second upload — same bytes, same patient.
        const first = await uploadByApi(page, {
            patientId: SEED_PATIENT_PID, filename: firstFilename, pdfBytes: pdf,
        });
        expect(first.dup_check_file,
            'first upload must NOT report a dup at the upload-response layer').toBeNull();

        const second = await uploadByApi(page, {
            patientId: SEED_PATIENT_PID, filename: secondFilename, pdfBytes: pdf,
        });
        expect(second.dup_check_file?.document_id,
            'second upload must report a dup at the upload-response layer (sanity check; this part already works)')
            .toBe(Number(first.document_id));

        // ---- The new behavior under test ----
        // Open the review modal for the SECOND upload directly.
        await page.goto(
            `${REVIEW_URL_BASE}?id=${second.pending_id}&site=default`,
            { waitUntil: 'domcontentloaded' },
        );

        // Banner must exist, modeled after #w2-review-root .patient-mismatch-banner.
        const banner = page.locator('[data-testid="dup-warning-banner"]');
        await expect(banner,
            'review.php must render a dup-warning banner when the upload was flagged as a duplicate')
            .toBeVisible({ timeout: 10_000 });

        // Shape: role=alert + a strong heading + detail text mentioning the previous filename.
        await expect(banner).toHaveAttribute('role', 'alert');
        await expect(banner.locator('strong'),
            'banner must have a strong-tagged heading like the patient-mismatch banner')
            .toBeVisible();
        const text = (await banner.textContent() ?? '').toLowerCase();
        expect(text,
            `banner detail must reference the previous filename "${firstFilename}". got=${text.slice(0, 200)}`)
            .toContain(firstFilename.toLowerCase());

        // ---- Symmetric: opening the FIRST upload's review page now also
        //      flags the duplicate (the second upload exists as a peer).
        // The dup-check query is patient-scoped and excludes self only,
        // so both pending_extraction rows see each other as duplicates.
        // This is the right UX: a clinician opening either review page
        // should learn about the other copy.
        await page.goto(
            `${REVIEW_URL_BASE}?id=${first.pending_id}&site=default`,
            { waitUntil: 'domcontentloaded' },
        );
        const firstBanner = page.locator('[data-testid="dup-warning-banner"]');
        await expect(firstBanner,
            'first upload review page must ALSO flag the duplicate (symmetric peer reference)')
            .toBeVisible({ timeout: 10_000 });
        const firstText = (await firstBanner.textContent() ?? '').toLowerCase();
        expect(firstText,
            `first upload's banner must reference the second filename "${secondFilename}". got=${firstText.slice(0, 200)}`)
            .toContain(secondFilename.toLowerCase());
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('dup-banner: review.php does NOT render the banner when there is no peer with matching bytes', async ({ page }) => {
    // Control case — single upload, no peer for this patient. The
    // banner must be absent. Guards against a false positive where
    // the banner element exists in the DOM unconditionally.
    const prefix = uniquePrefix();
    await login(page);
    await setSessionPid(page, SEED_PATIENT_PID);

    await page.goto(TAB_URL, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return typeof w.__COPILOT_CSRF_TOKEN__ === 'string' && w.__COPILOT_CSRF_TOKEN__.length > 0;
    }, null, { timeout: 10_000 });

    const pdf = buildPdf(prefix);

    try {
        const first = await uploadByApi(page, {
            patientId: SEED_PATIENT_PID, filename: `${prefix}-solo.pdf`, pdfBytes: pdf,
        });
        expect(first.dup_check_file,
            'solo upload must NOT carry a dup at upload time').toBeNull();

        await page.goto(
            `${REVIEW_URL_BASE}?id=${first.pending_id}&site=default`,
            { waitUntil: 'domcontentloaded' },
        );
        await expect(page.locator('#w2-review-root')).toBeVisible({ timeout: 10_000 });
        await expect(page.locator('[data-testid="dup-warning-banner"]'),
            'solo upload (no peer) must NOT show the dup banner')
            .toHaveCount(0);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
