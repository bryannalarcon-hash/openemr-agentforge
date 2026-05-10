/**
 * W2 — Q7 — VLM cold path during chat turns.
 *
 * Regression contract for the bug Q7 surfaces: when a clinician asks
 * about a document that exists in OpenEMR but has no Redis snapshot
 * (denied / expired / never-accepted), the chat-time `intake_extractor`
 * tool must fall through to a VLM cold path and return the document
 * content. DEMO_SCRIPT.md path C asserts the resulting Langfuse span
 * carries `tier='vlm'`.
 *
 * Production today: `intake_extractor` returns `status='not_found'` on
 * Redis miss. There is no DB lookup (tier 2) and no VLM cold path
 * (tier 3). The assistant replies "I don't have that document
 * attached" — no document content surfaces. This test pins the spec'd
 * behavior; it is RED on dev `a67f5f0ec` and goes GREEN once the cold
 * path lands in `intake-extractor.ts`.
 *
 * Reproduction script (manual / for debugging):
 *
 *   1. Boot local stack (dev-easy compose).
 *   2. Login as dr_chen, set pid=1, open the copilot panel.
 *   3. Upload p01-chen-lipid-panel.pdf. The /extract route writes a
 *      `tier:'vlm'` snapshot into Redis under
 *      `extraction:conv:{cid}:{did}` AND a `pending_extraction` row in
 *      MariaDB.
 *   4. In the review modal, click DENY (no accept_db, no
 *      accept-for-conversation). pending_extraction.status='denied'.
 *   5. Flush Redis:
 *        docker compose -f docker/development-easy/docker-compose.yml \
 *          exec redis redis-cli FLUSHALL
 *      The /extract mirror is gone. The DB row remains.
 *   6. Send a chat turn: "What was my LDL on the lipid panel I just
 *      uploaded?" The supervisor builds intake_extractor with the
 *      doc in attachedDocs[]. The tool calls extractionStore.get →
 *      null → returns not_found → chat reply has no LDL value.
 *
 * Spec'd behavior (Q7 fix):
 *
 *   - On Redis miss, intake_extractor falls through to a cold-path
 *     extractor: it fetches the document bytes via OpenEMR's
 *     controller.php, runs the VLM, caches the result back into
 *     Redis with tier='vlm', and returns the projection.
 *   - The Langfuse span for the chat turn must include an
 *     `intake_extractor` observation with the `tier` attribute set to
 *     'vlm' (i.e., the cold path actually fired, not a tier='session'
 *     hit).
 *   - The chat reply quotes a value the VLM read from the PDF.
 *
 * Cost: ~$0.05 per run (one Haiku 4.5 vision call + one chat turn
 * + one judge_b verdict). Skipped without LANGFUSE_* + cleanup creds.
 *
 * Run from agent/:
 *   OPENEMR_BASE_URL=https://localhost:9300 \
 *     W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
 *     LANGFUSE_BASE_URL=http://localhost:3001 \
 *     LANGFUSE_PUBLIC_KEY=pk-lf-local-dev-12345 \
 *     LANGFUSE_SECRET_KEY=sk-lf-local-dev-12345 \
 *     npx playwright test tests/smoke/w2-vlm-cold-path.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const FIXTURE_PDF = join(REPO_ROOT, 'example-documents', 'lab-results', 'p01-chen-lipid-panel.pdf');

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const LANGFUSE_BASE_URL = process.env['LANGFUSE_BASE_URL'] ?? 'http://localhost:3001';
const LANGFUSE_PUBLIC_KEY = process.env['LANGFUSE_PUBLIC_KEY'] ?? 'pk-lf-local-dev-12345';
const LANGFUSE_SECRET_KEY = process.env['LANGFUSE_SECRET_KEY'] ?? 'sk-lf-local-dev-12345';
const REDIS_CONTAINER = process.env['W2_REDIS_CONTAINER'] ?? 'development-easy-redis-1';
const SEED_PATIENT_PID = 1;

interface UploadResp {
    status?: string;
    data?: {
        pending_id?: number;
        document_id?: string;
    };
}

interface LangfuseObservation {
    id: string;
    name?: string;
    type?: string;
    output?: unknown;
    metadata?: Record<string, unknown>;
}

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', CHEN_USER);
    await page.fill('input[name="clearPass"]', CHEN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    // OpenEMR's post-login URL is /interface/main/tabs/main.php?token_main=...
    // — matched by /main\.php/. Allow 30s for cold OpenEMR boot.
    await page.waitForURL(/main\.php/, { timeout: 30_000 });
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

function flushRedis(): void {
    execSync(`docker exec ${REDIS_CONTAINER} redis-cli FLUSHALL`, { encoding: 'utf8' });
}

async function langfuseGet(path: string): Promise<unknown> {
    const auth = Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64');
    const res = await fetch(`${LANGFUSE_BASE_URL}${path}`, {
        headers: { authorization: `Basic ${auth}` },
    });
    if (!res.ok) throw new Error(`Langfuse ${path} → HTTP ${res.status}`);
    return res.json();
}

async function findRecentChatTraces(sinceMs: number): Promise<Array<{ id: string; name: string }>> {
    const r = await langfuseGet('/api/public/traces?limit=50') as { data: Array<{ id: string; name?: string; timestamp: string }> };
    return r.data
        .filter((t) => new Date(t.timestamp).getTime() >= sinceMs)
        .filter((t) => (t.name ?? '').includes('/chat'))
        .map((t) => ({ id: t.id, name: t.name ?? '' }));
}

async function getTraceObservations(traceId: string): Promise<LangfuseObservation[]> {
    // Langfuse v3 returns `observations` as an array of full objects
    // (not just ID strings). Each entry already has name + metadata so
    // there's no need for per-id GETs.
    const r = await langfuseGet(`/api/public/traces/${traceId}`) as {
        observations?: ReadonlyArray<unknown>;
    };
    if (!Array.isArray(r.observations)) return [];
    const out: LangfuseObservation[] = [];
    for (const o of r.observations) {
        if (typeof o === 'object' && o !== null) {
            out.push(o as LangfuseObservation);
        }
    }
    return out;
}

async function sendChatAndWaitForReply(page: Page, message: string): Promise<string> {
    // Snapshot the bubble count BEFORE sending so we can wait for a NEW
    // assistant bubble (the welcome bubble already has >30 chars and
    // would otherwise be mistaken for the reply).
    const baseline = await page.evaluate(() => {
        return document.querySelectorAll(
            '[data-testid="assistant-bubble"], .copilot-msg__bubble--assistant',
        ).length;
    });
    await page.locator('#chat-input').fill(message);
    await page.locator('#send-button').click();
    await page.waitForFunction(
        (base) => {
            const bubbles = document.querySelectorAll(
                '[data-testid="assistant-bubble"], .copilot-msg__bubble--assistant',
            );
            if (bubbles.length <= base) return false;
            const last = bubbles[bubbles.length - 1] as HTMLElement;
            return (last.innerText ?? '').trim().length > 30;
        },
        baseline,
        { timeout: 90_000 },
    );
    return page.evaluate(() => {
        const bubbles = document.querySelectorAll(
            '[data-testid="assistant-bubble"], .copilot-msg__bubble--assistant',
        );
        const last = bubbles[bubbles.length - 1] as HTMLElement | undefined;
        return (last?.innerText ?? '').trim();
    });
}

test('Q7: chat-time intake_extractor cold-path runs VLM when Redis is empty', async ({ page }) => {
    test.setTimeout(180_000);
    if (!CLEANUP_TOKEN) test.skip(true, 'requires W2_TEST_CLEANUP_TOKEN');

    const prefix = `q7-coldpath-${Date.now()}`;
    const sinceMs = Date.now();
    await login(page);
    await openPanel(page);

    const uploads: UploadResp[] = [];
    page.on('response', async (r) => {
        if (!r.url().includes('/oe-module-clinical-copilot/public/upload.php')) return;
        if (r.request().method() !== 'POST') return;
        try { uploads.push(await r.json() as UploadResp); }
        catch { /* tolerate non-JSON */ }
    });

    try {
        // 1. Upload the lipid-panel fixture. The agent /extract route runs
        //    a real Haiku 4.5 vision call and mirrors the result into Redis
        //    under extraction:conv:{cid}:{did} with tier='vlm'.
        await page.setInputFiles('#w2-upload-input', FIXTURE_PDF);
        const t0 = Date.now();
        while (uploads.length === 0 && Date.now() - t0 < 90_000) {
            await page.waitForTimeout(500);
        }
        expect(uploads.length, 'upload response must arrive').toBeGreaterThan(0);
        const upload = uploads[0]!;
        expect(upload.status).toBe('ok');
        const docId = upload.data?.document_id;
        expect(typeof docId).toBe('string');

        // 2. Open the review modal and click Deny. pending_extraction
        //    flips to status='denied'. NO accept_db row is written, and
        //    NO accept-for-conversation Redis write happens — but the
        //    /extract mirror from step 1 IS still in Redis.
        // The review modal auto-opens after upload — no need to click a
        // doc-card to summon it. Click Deny inside the modal's iframe
        // (review.js renders the buttons under #w2-review-root .actions
        // with class `action.deny`).
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 15_000 });
        const reviewFrame = page.frameLocator('#w2-modal-frame');
        await reviewFrame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 15_000 });
        await reviewFrame.locator('button.action.deny').click();
        await page.locator('#w2-review-modal').waitFor({ state: 'hidden', timeout: 15_000 });

        // 3. Flush Redis. Now the /extract mirror is gone and the
        //    intake_extractor tool's only data source is empty.
        flushRedis();

        // 4. Ask about the document. The supervisor builds intake_extractor
        //    with this doc in attachedDocs[]. On dev today the tool returns
        //    status='not_found' and the reply has no document content.
        //    With the Q7 fix in place, the cold path fires the VLM, the
        //    Langfuse `intake_extractor` span carries tier='vlm', and the
        //    reply quotes a value from the PDF.
        const reply = await sendChatAndWaitForReply(
            page,
            'Read the lipid panel PDF I just uploaded using intake_extractor and quote my exact LDL / cholesterol values.',
        );

        // 5a. Reply must reference a value visible on the lipid panel.
        //     The lipid-panel fixture prints LDL/HDL/total cholesterol
        //     numbers; the response should contain a digit-bearing
        //     fragment paired with one of those tokens.
        expect(
            reply,
            `reply must surface a real lipid value; got: ${reply.slice(0, 400)}`,
        ).toMatch(/(LDL|HDL|cholesterol|triglycerid)[^\n]*\d{1,4}/i);

        // 5b. Langfuse trace for the chat turn must show an
        //     `intake_extractor` observation with tier='vlm' (cold path
        //     fired). This is the load-bearing assertion: Q7's fix is
        //     about making this attribute accurate, not just present.
        const start = Date.now();
        let intakeSpan: LangfuseObservation | undefined;
        while (Date.now() - start < 30_000) {
            const traces = await findRecentChatTraces(sinceMs);
            for (const trace of traces) {
                const obs = await getTraceObservations(trace.id);
                const intake = obs.find((o) => o.name === 'intake_extractor');
                if (intake) { intakeSpan = intake; break; }
            }
            if (intakeSpan) break;
            await page.waitForTimeout(2000);
        }
        expect(intakeSpan, 'chat trace must contain an intake_extractor span').toBeTruthy();

        const meta = (intakeSpan!.metadata ?? {}) as Record<string, unknown>;
        expect(
            meta['tier'],
            `intake_extractor must report tier='vlm' on cold path; metadata=${JSON.stringify(meta)}`,
        ).toBe('vlm');

        console.log('\n✓ chat-time intake_extractor metadata:', JSON.stringify(meta));
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
