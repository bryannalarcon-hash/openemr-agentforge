/**
 * W2 — Kowalski extraction failure probe (REAL Anthropic, NOT a regression test).
 *
 * Diagnostic for: "uploaded 3 files and the kowalski one keeps running
 * into an issue about extraction." Two Kowalski files exist:
 *
 *   - p04-kowalski-cmp.pdf       (PDF lab result, 1 page)
 *   - p04-kowalski-intake.png    (PNG intake form, 1024×1456)
 *
 * Probe flow:
 *   1. Upload each file individually via the live #w2-upload-input
 *      with NO X-W2-Extract-Mode header (production path, real
 *      Anthropic Haiku 4.5).
 *   2. Capture upload.php's full response shape.
 *   3. Read pending_extraction.extraction_json from MariaDB.
 *   4. Read tokens_in / tokens_out from the agent's structured logs
 *      (matched by document_id) and compute cost.
 *   5. Cleanup uploaded test docs.
 *
 * Cost: 2 real Haiku 4.5 VLM calls. Pricing as of 2026:
 *   $1 / 1M input tokens, $5 / 1M output tokens.
 *
 * Run: cd agent && W2_TEST_CLEANUP_TOKEN=local-w2-test-secret npx playwright \
 *        test tests/smoke/w2-kowalski-probe.smoke.ts \
 *        --config tests/smoke/playwright.config.ts
 *
 * @package   AgentForge
 */

import { test, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

// Haiku 4.5 pricing — update if model changes.
const PRICE_PER_M_INPUT  = 1.00;
const PRICE_PER_M_OUTPUT = 5.00;

const KOWALSKI_FILES: Array<{ src: string; docType: 'lab_pdf' | 'intake_form'; mime: string }> = [
    { src: '/mnt/f/Downloads/example-documents/example-documents/lab-results/p04-kowalski-cmp.pdf',
      docType: 'lab_pdf',    mime: 'application/pdf' },
    { src: '/mnt/f/Downloads/example-documents/example-documents/intake-forms/p04-kowalski-intake.png',
      docType: 'intake_form', mime: 'image/png' },
];

interface UploadShape {
    status?: string;
    error?: string;
    detail?: string;
    data?: {
        pending_id?: number;
        document_id?: string;
        name?: string;
        extract?: {
            ok?: boolean;
            tier?: string;
            validation_errors?: number;
            warning?: { kind?: string; reason?: string; detail?: string };
            tokens_in?: number;
            tokens_out?: number;
        };
        dup_check?: unknown;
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

async function openPanel(page: Page): Promise<void> {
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

function readExtractionJson(documentId: string): { raw: string | null; len: number } {
    const query = `SELECT COALESCE(extraction_json, '') FROM pending_extraction WHERE document_id='${documentId}' ORDER BY id DESC LIMIT 1`;
    const out = execSync(
        `docker exec development-easy-mysql-1 mariadb -uopenemr -popenemr openemr -N -B -e "${query}"`,
        { encoding: 'utf8' },
    ).trim();
    if (!out || out === 'NULL') return { raw: null, len: 0 };
    return { raw: out, len: out.length };
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<void> {
    if (!CLEANUP_TOKEN) return;
    await page.request.post(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php',
        {
            headers: { 'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN, 'Content-Type': 'application/json' },
            data: JSON.stringify({ filename_prefix: prefix }),
        },
    );
}

test('PROBE: real Anthropic on both Kowalski files (PDF + PNG)', async ({ page }) => {
    test.setTimeout(180_000);

    const prefix = `w2-kowalski-${Date.now()}`;
    await login(page);
    await openPanel(page);

    const responses: UploadShape[] = [];
    page.on('response', async (r) => {
        if (!r.url().includes('/oe-module-clinical-copilot/public/upload.php')) return;
        if (r.request().method() !== 'POST') return;
        try {
            responses.push(await r.json() as UploadShape);
        } catch {
            // upload.php returned non-JSON — record as error sentinel
            responses.push({ status: 'error', error: 'non_json_response' });
        }
    });

    let totalIn = 0, totalOut = 0;
    console.log('\n========== W2 KOWALSKI EXTRACTION PROBE (REAL Anthropic Haiku 4.5) ==========');

    try {
        for (let i = 0; i < KOWALSKI_FILES.length; i++) {
            const f = KOWALSKI_FILES[i];
            const dst = `/tmp/${prefix}-${i + 1}-${f.src.split('/').pop()}`;
            execSync(`cp '${f.src}' '${dst}'`);
            const sizeBytes = Number(execSync(`stat -c%s '${dst}'`, { encoding: 'utf8' }).trim());

            console.log(`\n--- file[${i + 1}] ${f.src.split('/').pop()} (${(sizeBytes / 1024).toFixed(1)} KB, doc_type=${f.docType}) ---`);

            const beforeCount = responses.length;
            const t0 = Date.now();
            // Per-file upload via the live input. The panel's filename
            // heuristic (lower.includes('intake')) routes the PNG through
            // doc_type=intake_form, the PDF through doc_type=lab_pdf —
            // matching the production code path.
            await page.setInputFiles('#w2-upload-input', dst);
            await page.waitForFunction(
                (expected) => responses_via_perf(expected),
                beforeCount + 1,
                { timeout: 90_000 },
            ).catch(() => undefined);
            // Polling fallback (waitForFunction's expression won't see
            // the closure — use direct response count via page.evaluate).
            const deadline = Date.now() + 90_000;
            while (responses.length <= beforeCount && Date.now() < deadline) {
                await page.waitForTimeout(500);
            }
            const elapsed = Math.round((Date.now() - t0) / 1000);

            const r = responses[responses.length - 1] ?? { status: 'no_response' };
            const docId = r.data?.document_id ?? '?';
            const ok = r.data?.extract?.ok;
            const warn = r.data?.extract?.warning ?? null;
            const tier = r.data?.extract?.tier ?? '-';
            const verrs = r.data?.extract?.validation_errors ?? 0;
            const tIn  = r.data?.extract?.tokens_in  ?? 0;
            const tOut = r.data?.extract?.tokens_out ?? 0;
            totalIn  += tIn;
            totalOut += tOut;

            console.log(`  elapsed=${elapsed}s  http=${r.status}  error=${r.error ?? '-'}  detail=${r.detail ?? '-'}`);
            console.log(`  document_id=${docId}  name=${r.data?.name ?? '-'}`);
            console.log(`  extract.ok=${ok}  tier=${tier}  validation_errors=${verrs}`);
            console.log(`  extract.warning=${JSON.stringify(warn)}`);
            console.log(`  tokens_in=${tIn}  tokens_out=${tOut}`);

            if (typeof docId === 'string' && docId !== '?') {
                const ej = readExtractionJson(docId);
                if (ej.raw) {
                    console.log(`  pending_extraction.extraction_json (${ej.len} bytes):`);
                    console.log(`    ${ej.raw.length > 1200 ? ej.raw.slice(0, 1200) + '…(truncated)' : ej.raw}`);
                } else {
                    console.log(`  pending_extraction.extraction_json: NULL or empty`);
                }
            }

            // Settle the modal between files (close it so the next
            // upload starts cleanly).
            await page.evaluate(() => {
                const modal = document.getElementById('w2-review-modal');
                const close = document.getElementById('w2-modal-close');
                if (modal && !modal.hidden && close) close.click();
            }).catch(() => undefined);
            await page.waitForTimeout(500);
        }

        // Cost summary.
        const costIn  = (totalIn  / 1_000_000) * PRICE_PER_M_INPUT;
        const costOut = (totalOut / 1_000_000) * PRICE_PER_M_OUTPUT;
        const total   = costIn + costOut;
        console.log('\n========== COST SUMMARY ==========');
        console.log(`model: claude-haiku-4-5-20251001  ($${PRICE_PER_M_INPUT}/M in, $${PRICE_PER_M_OUTPUT}/M out)`);
        console.log(`tokens: in=${totalIn}  out=${totalOut}`);
        console.log(`cost:   in=$${costIn.toFixed(6)}  out=$${costOut.toFixed(6)}  TOTAL=$${total.toFixed(6)}`);
        console.log('====================================\n');
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

// Workaround: page.waitForFunction's expression runs in the browser, so
// it can't see the Node-side `responses` array. The polling loop above
// covers this.
function responses_via_perf(_expected: number): boolean {
    return false;
}
