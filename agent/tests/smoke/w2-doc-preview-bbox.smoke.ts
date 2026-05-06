/**
 * T2 — Bbox overlays in the doc-preview modal (not just the review modal).
 *
 * The user said: "The bounding box is not visible in the document
 * preview during upload." Today renderBboxOverlays runs only inside
 * review.js (the review modal). After Accept-for-Conversation, when
 * the user clicks the doc card in the chat log, the source PDF
 * re-opens in a separate `#w2-doc-modal` — and that surface had no
 * bbox layer. This spec asserts the new bbox overlay path:
 *
 *   1. Upload a stub-extracted lab PDF.
 *   2. Click "Accept for conversation".
 *   3. Click the doc card to re-open the source PDF.
 *   4. Assert ≥ 1 .bbox-overlay element exists inside #w2-doc-modal AND is
 *      visible (non-zero box; not painted across the whole page).
 *   5. Assert the overlay coordinates match what the review modal
 *      rendered for the same doc — visual-fidelity contract: the same
 *      letter-size approximation drives both surfaces.
 *
 * Run from agent/ (after starting the local stack):
 *   OPENEMR_BASE_URL=https://localhost:9300 \
 *   W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
 *     npx playwright test tests/smoke/w2-doc-preview-bbox.smoke.ts \
 *     --config tests/smoke/playwright.config.ts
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

const SEED_PATIENT_PID = 1;

function uniquePrefix(): string {
    return `w2-bbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-bbox-'));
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

async function openPanel(page: Page): Promise<void> {
    await setSessionPid(page, SEED_PATIENT_PID);
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.waitForFunction(
        () => {
            const el = document.getElementById('status-text');
            const txt = (el?.textContent ?? '').trim();
            return /^(In visit|Next|Manual|Active):/i.test(txt);
        },
        null,
        { timeout: 30_000 },
    );
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'stub', testToken: token };
    }, CLEANUP_TOKEN);
}

async function cleanupByPrefix(page: Page, prefix: string): Promise<void> {
    if (!CLEANUP_TOKEN) return;
    const url = '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-cleanup.php';
    try {
        await page.request.post(url, {
            headers: {
                'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
                'Content-Type': 'application/json',
            },
            data: JSON.stringify({ filename_prefix: prefix }),
        });
    } catch {
        // best-effort
    }
}

test('T2: doc-preview modal renders bbox overlays for accept_session uploads', async ({ page }) => {
    const dir = screenshotDir('t2-bbox-doc-preview');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    try {
        await page.setInputFiles('#w2-upload-input', fixturePath);
        await page.waitForResponse(
            (r) => r.url().includes('/oe-module-clinical-copilot/public/upload.php')
                && r.request().method() === 'POST',
            { timeout: 30_000 },
        );
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });
        await snap(page, dir, '01-review-modal-open');

        // Capture the bbox overlay coordinates inside the review modal so
        // we can compare to the doc-preview modal afterwards (same
        // letter-size approximation drives both surfaces).
        const reviewBboxRects = await frame.locator('#w2-review-root .bbox-overlay').evaluateAll(
            (els: Element[]) => els.map((el) => {
                const rect = (el as HTMLElement).getBoundingClientRect();
                return {
                    leftPct: parseFloat((el as HTMLElement).style.left || '0'),
                    topPct: parseFloat((el as HTMLElement).style.top || '0'),
                    widthPct: parseFloat((el as HTMLElement).style.width || '0'),
                    heightPct: parseFloat((el as HTMLElement).style.height || '0'),
                    width: rect.width,
                    height: rect.height,
                };
            }),
        );
        expect(reviewBboxRects.length, 'review modal must render at least 1 bbox overlay (sanity check)').toBeGreaterThan(0);

        // Accept for conversation. Wait for the postMessage outcome that
        // panel.js's handler converts into a doc card.
        const outcomePromise = page.evaluate(
            () => new Promise<{ action: string; status: number; document_id: string; hasExtraction: boolean }>((resolve) => {
                const handler = (ev: MessageEvent): void => {
                    const data = ev.data as {
                        type?: string; action?: string; status?: number;
                        document_id?: string; extraction?: unknown;
                    };
                    if (data && data.type === 'w2-review-outcome') {
                        window.removeEventListener('message', handler);
                        resolve({
                            action: String(data.action ?? ''),
                            status: Number(data.status ?? 0),
                            document_id: String(data.document_id ?? ''),
                            hasExtraction: data.extraction !== null && typeof data.extraction === 'object',
                        });
                    }
                };
                window.addEventListener('message', handler);
                setTimeout(() => {
                    window.removeEventListener('message', handler);
                    resolve({ action: '__timeout__', status: 0, document_id: '', hasExtraction: false });
                }, 20_000);
            }),
        );
        await frame.locator('.action.accept-conv').click();
        const outcome = await outcomePromise;
        expect(outcome.action, 'expected w2-review-outcome=accept_session').toBe('accept_session');
        expect(outcome.status).toBe(200);
        expect(outcome.hasExtraction, 'review.js must include the extraction in the postMessage payload — drives doc-preview bbox layer').toBe(true);
        await snap(page, dir, '02-after-accept');

        // The doc card must render in the chat log.
        const card = page.locator('[data-w2-attached-doc]');
        await card.waitFor({ state: 'visible', timeout: 10_000 });

        // Click the card → doc-preview modal opens.
        await card.click();
        const docModal = page.locator('#w2-doc-modal:not([hidden])');
        await docModal.waitFor({ state: 'visible', timeout: 5_000 });
        await snap(page, dir, '03-doc-preview-open');

        // ── The contract this MR adds ──
        // The doc-preview modal must now render the same per-citation
        // bbox overlays the review modal does. Without this, the user
        // who clicks the chat-log doc card sees ONLY a plain PDF —
        // breaking the "click chip → see highlighted source" loop.
        const docModalBboxes = page.locator('#w2-doc-modal .bbox-overlay');
        await docModalBboxes.first().waitFor({ state: 'attached', timeout: 5_000 });
        const docBboxCount = await docModalBboxes.count();
        expect(docBboxCount, 'doc-preview modal must render bbox overlays (≥ 1)').toBeGreaterThan(0);

        // Visibility check — overlays must have non-zero box, NOT painted
        // across the entire embed (the bug #7 "pink whole page" symptom).
        const docBboxRects = await docModalBboxes.evaluateAll(
            (els: Element[]) => els.map((el) => {
                const rect = (el as HTMLElement).getBoundingClientRect();
                return {
                    leftPct: parseFloat((el as HTMLElement).style.left || '0'),
                    topPct: parseFloat((el as HTMLElement).style.top || '0'),
                    widthPct: parseFloat((el as HTMLElement).style.width || '0'),
                    heightPct: parseFloat((el as HTMLElement).style.height || '0'),
                    width: rect.width,
                    height: rect.height,
                };
            }),
        );
        for (const r of docBboxRects) {
            expect(r.widthPct, 'bbox must NOT cover the entire page width').toBeLessThan(95);
            expect(r.heightPct, 'bbox must NOT cover the entire page height').toBeLessThan(95);
            expect(r.width, 'bbox must have a non-zero rendered width').toBeGreaterThan(0);
            expect(r.height, 'bbox must have a non-zero rendered height').toBeGreaterThan(0);
        }

        // Coordinate-fidelity contract: the doc-preview overlay rects
        // must use the SAME percentage placements the review modal did.
        // (Same letter-size approximation; the absolute pixel sizes
        // differ because the modals have different layouts.) Compare
        // by leftPct / topPct to avoid pinning to layout details.
        expect(docBboxRects.length).toBe(reviewBboxRects.length);
        for (let i = 0; i < docBboxRects.length; i += 1) {
            const dr = docBboxRects[i]!;
            const rr = reviewBboxRects[i]!;
            expect(Math.abs(dr.leftPct - rr.leftPct)).toBeLessThan(0.5);
            expect(Math.abs(dr.topPct - rr.topPct)).toBeLessThan(0.5);
        }
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
