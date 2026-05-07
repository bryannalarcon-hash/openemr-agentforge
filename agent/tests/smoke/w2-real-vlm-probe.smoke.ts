/**
 * W2 — REAL Anthropic VLM probe.
 *
 * NOT a regression test. A diagnostic. Runs the actual production path
 * (no X-W2-Extract-Mode override) so the agent calls real Anthropic
 * VLM with real PDF bytes. Captures:
 *
 *   - upload.php's full response (status, dup_check, extract.warning, name)
 *   - pending_extraction.extraction_json from the DB after upload
 *
 * for each of three real PDFs uploaded as a batch + a single retry of
 * the same file. The output goes to stdout via console.log so the
 * Playwright reporter prints it; the test always passes — its only
 * job is to surface the literal shape Anthropic returns so we can
 * reason about why the user's "only 1 of N has fields" report
 * doesn't reproduce in stub-mode tests.
 *
 * Cost: ~3-4 real Anthropic VLM calls per run (1 batch of 3 + 1 retry).
 * The user explicitly authorized real Anthropic for this single use.
 *
 * @package   AgentForge
 */

import { test, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

const REAL_PDF_DIR = '/mnt/f/Downloads/example-documents/example-documents/lab-results';
const REAL_LAB_PDFS = [
    `${REAL_PDF_DIR}/p01-chen-lipid-panel.pdf`,
    `${REAL_PDF_DIR}/p02-whitaker-cbc.pdf`,
    `${REAL_PDF_DIR}/p04-kowalski-cmp.pdf`,
];

interface UploadResponseShape {
    status?: string;
    error?: string;
    data?: {
        pending_id?: number;
        document_id?: string;
        name?: string;
        extract?: { ok?: boolean; warning?: { kind?: string; reason?: string; detail?: string }; tier?: string; validation_errors?: number };
        dup_check?: { file?: { document_id?: number; name?: string; date?: string } | null; fields?: unknown };
    };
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

async function openPanelProductionMode(page: Page): Promise<void> {
    // CRITICAL: do NOT set __W2_TEST.extractMode here. We want the
    // production path: panel.js sends NO X-W2-Extract-Mode header,
    // upload.php strips any override (no token match), agent's
    // /extract route falls through to the real Anthropic extractor.
    await setSessionPid(page, SEED_PATIENT_PID);
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.waitForFunction((expected) => {
        const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
        return w.__W2_DEBUG_INT_PID === String(expected);
    }, SEED_PATIENT_PID, { timeout: 15_000 });
}

/** Read pending_extraction.extraction_json directly from MariaDB so we
 *  see the literal data Anthropic returned (not the panel's interpretation). */
function readExtractionJson(documentId: string): {
    raw: string | null;
    fields_len: number | null;
    medications_len: number | null;
    allergies_len: number | null;
    schema_version: string | null;
    has_demographics_name: boolean;
    has_chief_concern: boolean;
} {
    const query = `SELECT extraction_json FROM pending_extraction WHERE document_id = '${documentId}' ORDER BY id DESC LIMIT 1`;
    const out = execSync(
        `docker exec development-easy-mysql-1 mariadb -uopenemr -popenemr openemr -N -B -e "${query}"`,
        { encoding: 'utf8' },
    ).trim();
    if (!out || out === 'NULL') {
        return {
            raw: null, fields_len: null, medications_len: null, allergies_len: null,
            schema_version: null, has_demographics_name: false, has_chief_concern: false,
        };
    }
    try {
        const data = JSON.parse(out) as {
            schema_version?: string;
            fields?: unknown[];
            current_medications?: unknown[];
            allergies?: unknown[];
            demographics?: { name?: string };
            chief_concern?: string;
            medications?: unknown[];
        };
        return {
            raw: out.length > 600 ? out.slice(0, 600) + '…(truncated)' : out,
            fields_len: Array.isArray(data.fields) ? data.fields.length : null,
            medications_len:
                Array.isArray(data.current_medications) ? data.current_medications.length :
                Array.isArray(data.medications) ? data.medications.length : null,
            allergies_len: Array.isArray(data.allergies) ? data.allergies.length : null,
            schema_version: data.schema_version ?? null,
            has_demographics_name: !!(data.demographics?.name && data.demographics.name.trim().length > 0),
            has_chief_concern: !!(data.chief_concern && data.chief_concern.trim().length > 0),
        };
    } catch {
        return {
            raw: out,
            fields_len: null, medications_len: null, allergies_len: null,
            schema_version: null, has_demographics_name: false, has_chief_concern: false,
        };
    }
}

interface CleanupBody {
    deleted?: { documents?: number };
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

test('PROBE: real Anthropic VLM behavior on parallel batch + retry', async ({ page }) => {
    test.setTimeout(180_000); // 3 minutes — real Anthropic latency.

    // Tag every uploaded file with this prefix so cleanup can scrub
    // the test's writes from the DB at end-of-test.
    const prefix = `w2-probe-${Date.now()}`;

    await login(page);
    await openPanelProductionMode(page);

    // Capture all upload.php responses during the batch.
    const responses: UploadResponseShape[] = [];
    page.on('response', async (r) => {
        if (!r.url().includes('/oe-module-clinical-copilot/public/upload.php')) return;
        if (r.request().method() !== 'POST') return;
        try {
            const body = await r.json() as UploadResponseShape;
            responses.push(body);
        } catch (err) {
            console.log(`[probe] upload.php response not JSON: ${err}`);
        }
    });

    // Stage the real PDFs under unique filenames so cleanup picks them up.
    const stagedPaths = REAL_LAB_PDFS.map((src, i) => {
        const dst = `/tmp/${prefix}-${i + 1}-${src.split('/').pop()}`;
        execSync(`cp '${src}' '${dst}'`);
        return dst;
    });

    console.log('\n========== W2 REAL-ANTHROPIC PROBE ==========');
    console.log(`uploading ${stagedPaths.length} real PDFs in parallel via the live #w2-upload-input`);
    console.log(`PDFs:\n  ${stagedPaths.join('\n  ')}`);

    const t0 = Date.now();
    try {
        await page.setInputFiles('#w2-upload-input', stagedPaths);

        // Wait for all 3 responses to land. Real Anthropic latency for
        // a multi-page PDF is 5-15s each; with parallel calls, the
        // batch should complete in ~15-30s.
        await page.waitForFunction(
            (expected) => {
                // Count upload.php responses captured so far via window's
                // performance entries.
                const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
                const uploads = entries.filter((e) => e.name.includes('upload.php')).length;
                return uploads >= expected;
            },
            stagedPaths.length,
            { timeout: 120_000 },
        );

        // Give the Node event loop a tick to drain the response.json() handlers above.
        await page.waitForTimeout(2000);

        const elapsed = Math.round((Date.now() - t0) / 1000);
        console.log(`\n========== BATCH COMPLETED in ~${elapsed}s ==========`);
        console.log(`captured ${responses.length} upload.php responses`);

        for (let i = 0; i < responses.length; i++) {
            const r = responses[i];
            const docId = r.data?.document_id ?? '?';
            const name = r.data?.name ?? '?';
            console.log(`\n--- response[${i}] doc_id=${docId} name=${name} ---`);
            console.log(`  status=${r.status}  error=${r.error ?? '-'}`);
            console.log(`  extract.ok=${r.data?.extract?.ok}  tier=${r.data?.extract?.tier}  validation_errors=${r.data?.extract?.validation_errors}`);
            console.log(`  extract.warning=${JSON.stringify(r.data?.extract?.warning ?? null)}`);
            console.log(`  dup_check.file=${JSON.stringify(r.data?.dup_check?.file ?? null)}`);

            if (typeof docId === 'string' && docId !== '?') {
                const ej = readExtractionJson(docId);
                console.log(`  pending_extraction.extraction_json:`);
                console.log(`    schema_version=${ej.schema_version}`);
                console.log(`    fields_len=${ej.fields_len}  medications_len=${ej.medications_len}  allergies_len=${ej.allergies_len}`);
                console.log(`    has_demographics_name=${ej.has_demographics_name}  has_chief_concern=${ej.has_chief_concern}`);
                console.log(`    raw=${ej.raw ?? 'NULL'}`);
            }
        }

        // RETRY — upload one of the same files a second time. Captures
        // dup_check.file behavior on a real-Anthropic prior extraction
        // (regardless of whether that prior extraction had data).
        console.log(`\n========== RETRY UPLOAD ==========`);
        const retryPath = stagedPaths[0]; // re-upload chen lipid panel
        const beforeRetryCount = responses.length;
        await page.setInputFiles('#w2-upload-input', retryPath);
        await page.waitForFunction(
            (expected) => {
                const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
                return entries.filter((e) => e.name.includes('upload.php')).length >= expected;
            },
            beforeRetryCount + 1,
            { timeout: 60_000 },
        );
        await page.waitForTimeout(2000);

        const retry = responses[responses.length - 1];
        console.log(`\n--- retry response (same bytes as response[0]) ---`);
        console.log(`  status=${retry?.status}  error=${retry?.error ?? '-'}`);
        console.log(`  extract.warning=${JSON.stringify(retry?.data?.extract?.warning ?? null)}`);
        console.log(`  dup_check.file=${JSON.stringify(retry?.data?.dup_check?.file ?? null)}`);
        console.log(`  doc_id=${retry?.data?.document_id}  name=${retry?.data?.name}`);

        // Behavioral check on the queue at end of batch.
        const queueState = await page.evaluate(() => {
            const w = window as unknown as { __W2_DEBUG_QUEUE_LENGTH?: number; __W2_DEBUG_QUEUE_INDEX?: number };
            return { length: w.__W2_DEBUG_QUEUE_LENGTH, index: w.__W2_DEBUG_QUEUE_INDEX };
        });
        console.log(`\nqueue state: length=${queueState.length} index=${queueState.index}`);

        // Persistent toast (was rendered by panel.js at end of batch)?
        const persistentToast = await page.locator('[data-testid="error-toast-persistent"]').count();
        console.log(`persistent error toast count: ${persistentToast}`);
        if (persistentToast > 0) {
            const text = await page.locator('[data-testid="error-toast-persistent"]').first().textContent();
            console.log(`persistent toast text: ${(text ?? '').slice(0, 400)}`);
        }
        // Any regular (auto-dismissing) error toasts?
        const regularToast = await page.locator('[data-testid="error-toast"]').count();
        console.log(`regular error toast count: ${regularToast}`);
        if (regularToast > 0) {
            const text = await page.locator('[data-testid="error-toast"]').first().textContent();
            console.log(`regular toast text: ${(text ?? '').slice(0, 400)}`);
        }

        console.log(`\n========== END PROBE ==========\n`);
    } finally {
        // Cleanup ALL uploaded test docs (matches by filename prefix).
        const cleaned = await cleanupByPrefix(page, prefix);
        console.log(`[probe] cleanup deleted ${cleaned.deleted?.documents ?? 0} document rows`);
    }
});
