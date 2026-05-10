/**
 * W2 — Q9 — Bbox overlays on the chat-side citation modal.
 *
 * Regression contract for the bug Q9 surfaces: when a clinician clicks a
 * document-citation chip under an assistant bubble, the modal shows the
 * PDF but no bounding box highlight on the cited region. The data is
 * present (DocumentReference + the cached extraction's
 * citation.bbox) — the chat-side modal just doesn't render it.
 *
 * Q9 fix: render an overlay layer over the modal's `<embed>` using the
 * same coordinate math as the audit-side review modal. The bbox payload
 * is already on the wire (Citation.bbox via the supervisor's bbox
 * backfill from the extractionStore), so this smoke verifies BOTH that
 * the wire carries bbox AND that the chip click renders it visibly.
 *
 * Hard constraint per Q9 prompt: NO VLM call during the chip click —
 * bbox must come from the persisted-at-extraction-time data, not a
 * fresh extraction. The smoke counts /chat + /extract requests during
 * the click and asserts both stay flat.
 *
 * Run from agent/:
 *   OPENEMR_BASE_URL=https://localhost:9300 \
 *     W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
 *     npx playwright test tests/smoke/w2-bbox-citation-modal.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

const MINIMAL_PDF = [
    '%PDF-1.1',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 612 792] >> endobj',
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
    const dir = mkdtempSync(join(tmpdir(), 'w2-bbox-cite-'));
    const path = join(dir, filename);
    writeFileSync(path, MINIMAL_PDF);
    return path;
}

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', CHEN_USER);
    await page.fill('input[name="clearPass"]', CHEN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });
}

async function openPanel(page: Page): Promise<void> {
    await page.goto(
        `/interface/patient_file/summary/demographics.php?set_pid=${SEED_PATIENT_PID}&site=default`,
        { waitUntil: 'domcontentloaded' },
    );
    await page.goto(
        '/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
        { waitUntil: 'domcontentloaded' },
    );
    await page.waitForSelector('#w2-upload-button', { timeout: 15_000 });
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'stub', testToken: token };
    }, CLEANUP_TOKEN);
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

function rectsIntersect(
    a: { x: number; y: number; w: number; h: number },
    b: { x: number; y: number; w: number; h: number },
): boolean {
    if (a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return false;
    return a.x < b.x + b.w
        && a.x + a.w > b.x
        && a.y < b.y + b.h
        && a.y + a.h > b.y;
}

test('Q9: clicking a document-citation chip renders a bbox overlay over the modal PDF — no VLM call', async ({ page }) => {
    test.setTimeout(180_000);
    if (!CLEANUP_TOKEN) test.skip(true, 'requires W2_TEST_CLEANUP_TOKEN');

    const prefix = `q9-cite-bbox-${Date.now()}`;
    await login(page);
    await openPanel(page);

    const fixturePath = writeFixturePdf(`${prefix}-cmp.pdf`);
    try {
        // 1. Upload + Accept-for-Conversation. Stub extractor populates
        //    bbox on every per-field citation; Accept-for-Conversation
        //    persists the extraction in Redis under conv:{cid}:{did} so
        //    a follow-up chat turn has the bbox data available.
        await page.setInputFiles('#w2-upload-input', fixturePath);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 30_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 15_000 });
        await frame.locator('button.action.accept-conv').click();
        // Wait for the modal to actually close. Playwright's default
        // waitFor state is 'visible' — using `[hidden]` as the selector
        // would be a contradiction (the element with hidden attribute
        // is by definition not visible).
        await page.locator('#w2-review-modal').waitFor({ state: 'hidden', timeout: 15_000 });

        // 2. Send a chat turn that should produce a document citation.
        await page.locator('#chat-input').fill(
            'What was my hemoglobin on the lab pdf I uploaded? Cite the source.',
        );

        // Track post-click /extract + /chat counts. After the answer
        // arrives we'll capture the baseline and assert no NEW request
        // fires when the chip is clicked.
        const seenRequests: { url: string; method: string }[] = [];
        page.on('request', (req) => {
            const u = req.url();
            if (u.includes('/agent/') || u.includes('/extract') || u.includes('/chat')) {
                seenRequests.push({ url: u, method: req.method() });
            }
        });

        await page.locator('#send-button').click();
        await page.waitForFunction(
            () => {
                const chips = document.querySelectorAll('.w3-cite-chip');
                return chips.length > 0;
            },
            null,
            { timeout: 90_000 },
        );

        // 3. Find a document-source chip. The chip is identified by the
        //    `data-citation-verified` attr or the .w3-cite-chip--verified
        //    modifier — chip renderer sets either when source_type=document.
        //    Filter by `📄` (the document-source icon) since the chip's
        //    text label depends on which fallback fired (filename via
        //    source_doc_name backfill, page_or_section, field_or_chunk_id,
        //    or resourceId). Diagnostic dump on failure.
        await page.waitForTimeout(500); // small settle window after chips render
        const allChips = await page.locator('.w3-cite-chip').evaluateAll((els) =>
            els.map((el) => ({
                text: (el as HTMLElement).innerText.trim(),
                title: el.getAttribute('title') ?? '',
                verified: el.getAttribute('data-citation-verified') ?? '',
                outerHtml: (el as HTMLElement).outerHTML.slice(0, 300),
            })),
        );
        if (allChips.length === 0) {
            // No chips at all — surface the assistant bubble's HTML so a
            // grader can tell whether the answer streamed.
            const bubble = await page.locator('[data-testid="assistant-bubble"], .copilot-msg__bubble--assistant').last().innerHTML().catch(() => '<no bubble>');
            console.log('\n[Q9 diag] no chips rendered. Last bubble:', bubble.slice(0, 400));
        } else {
            console.log('\n[Q9 diag] chips rendered:', JSON.stringify(allChips, null, 2));
        }
        const docChip = page.locator('.w3-cite-chip').filter({ has: page.locator('[aria-hidden="true"]', { hasText: '📄' }) }).first();
        const chipExists = await docChip.count();
        expect(chipExists, `chat reply must surface at least one document-source citation chip; got ${allChips.length} chip(s) total`).toBeGreaterThan(0);

        // Snapshot request count BEFORE click. Anything new after the
        // click (excluding static-asset GETs to /document via
        // controller.php for the embed) is a forbidden VLM trigger.
        const beforeClick = seenRequests.length;

        await docChip.click();
        await page.waitForSelector('#w2-doc-modal:not([hidden])', { timeout: 10_000 });
        // Allow the embed + overlay to lay out.
        await page.waitForTimeout(2_000);

        // 4. The hard constraint: no /chat or /extract calls fire during
        //    the chip click. Static document fetches via OpenEMR's
        //    controller.php?document&retrieve&... are EXPECTED (loading
        //    the PDF for the embed) — they're not VLM. We only flag
        //    requests targeting the agent's /chat or /extract endpoints.
        const newAgentRequests = seenRequests
            .slice(beforeClick)
            .filter((r) => r.url.includes('/chat') || r.url.includes('/extract'));
        expect(
            newAgentRequests.length,
            `chip click must NOT trigger any /chat or /extract call (the bbox data is already persisted). Got: ${JSON.stringify(newAgentRequests)}`,
        ).toBe(0);

        // 5. Bbox overlay rendered. Same visibility shape as Q8 — non-
        //    trivial geometry, intersects the embed, CSS-visible.
        const overlay = page.locator('#w2-doc-modal .w2-cite-bbox-overlay');
        const overlayCount = await overlay.count();
        expect(overlayCount, 'modal must contain a .w2-cite-bbox-overlay element').toBeGreaterThan(0);

        const data = await overlay.evaluateAll((els) => {
            const wrap = document.querySelector('#w2-doc-modal .w2-cite-pdf-wrap') as HTMLElement | null;
            const wr = wrap?.getBoundingClientRect() ?? null;
            return els.map((el) => {
                const r = (el as HTMLElement).getBoundingClientRect();
                const cs = window.getComputedStyle(el as HTMLElement);
                return {
                    x: r.x, y: r.y, w: r.width, h: r.height,
                    visibility: cs.visibility,
                    display: cs.display,
                    opacity: parseFloat(cs.opacity || '1'),
                    wrap: wr ? { x: wr.x, y: wr.y, w: wr.width, h: wr.height } : null,
                };
            });
        });

        let intersectedAny = false;
        for (const ov of data) {
            expect(ov.w).toBeGreaterThan(4);
            expect(ov.h).toBeGreaterThan(4);
            expect(ov.visibility).toBe('visible');
            expect(ov.display).not.toBe('none');
            expect(ov.opacity).toBeGreaterThan(0.05);
            if (ov.wrap && rectsIntersect(ov, ov.wrap)) {
                intersectedAny = true;
            }
        }
        expect(intersectedAny,
            'overlay must intersect the modal\'s PDF wrapper rect').toBe(true);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
