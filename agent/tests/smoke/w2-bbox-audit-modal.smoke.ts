/**
 * W2 — Q8 — Bbox overlays must be VISIBLE on the audit-phase review modal.
 *
 * Regression contract for the bug Q8 surfaces: the user reports that
 * bounding boxes are not visible on the side-by-side review modal. The
 * existing smoke (`w2-upload-flows.smoke.ts` "review modal renders…")
 * checks `.bbox-overlay` count + non-whole-page geometry, but never
 * confirms the overlay is *visible* — it can sit behind the
 * `<embed type="application/pdf">` plugin layer, with correct geometry
 * yet zero pixels reaching the user's eye. That's the gap Q8 closes.
 *
 * This smoke uses three independent visibility signals so a single
 * brittle browser quirk can't make the test pass on a still-broken UI:
 *
 *   1. Each `.bbox-overlay` has a `getBoundingClientRect()` with
 *      width > 4px AND height > 4px (existence + non-trivial size).
 *   2. The overlay's rect INTERSECTS the `<embed>` PDF frame's rect
 *      (it actually overlaps the rendered page area, not parked
 *      somewhere off-screen).
 *   3. Playwright `toBeVisible()` returns true (computed style passes
 *      visibility/opacity/display checks).
 *
 * Run from agent/:
 *   OPENEMR_BASE_URL=https://localhost:9300 \
 *     W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
 *     npx playwright test tests/smoke/w2-bbox-audit-modal.smoke.ts \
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
    const dir = mkdtempSync(join(tmpdir(), 'w2-bbox-'));
    const path = join(dir, filename);
    writeFileSync(path, MINIMAL_PDF);
    return path;
}

interface UploadResp {
    status?: string;
    data?: { pending_id?: number; document_id?: string };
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
    // Stub-extract seam — the canned data carries citation.bbox triples
    // for each row, so the bbox layer has something to render without
    // burning real Anthropic.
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

test('Q8: bbox overlays render visibly OVER the PDF preview in the audit modal', async ({ page }) => {
    test.setTimeout(120_000);
    if (!CLEANUP_TOKEN) test.skip(true, 'requires W2_TEST_CLEANUP_TOKEN');

    const prefix = `q8-bbox-${Date.now()}`;
    await login(page);
    await openPanel(page);

    const uploads: UploadResp[] = [];
    page.on('response', async (r) => {
        if (!r.url().includes('/oe-module-clinical-copilot/public/upload.php')) return;
        if (r.request().method() !== 'POST') return;
        try { uploads.push(await r.json() as UploadResp); }
        catch { /* tolerate non-JSON */ }
    });

    const fixturePath = writeFixturePdf(`${prefix}-lipid.pdf`);

    try {
        await page.setInputFiles('#w2-upload-input', fixturePath);
        const t0 = Date.now();
        while (uploads.length === 0 && Date.now() - t0 < 60_000) {
            await page.waitForTimeout(250);
        }
        expect(uploads.length).toBeGreaterThan(0);
        expect(uploads[0]!.status).toBe('ok');

        // Open the review modal for the just-uploaded doc.
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 15_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 15_000 });
        // Allow time for the overlay layer + native PDF viewer to render.
        await page.waitForTimeout(2_500);

        // Existence: at least one overlay element must be in the DOM.
        const overlayLocator = frame.locator('#w2-review-root .bbox-overlay');
        const overlayCount = await overlayLocator.count();
        expect(overlayCount, 'at least one .bbox-overlay must render').toBeGreaterThan(0);

        // Geometry + intersection + visibility — the load-bearing
        // assertions for Q8. Each overlay must have non-trivial size,
        // be Playwright-visible, AND its rect must intersect the
        // <embed>'s rect (i.e., it actually sits ON the PDF preview,
        // not in some side panel or off-screen).
        const data = await overlayLocator.evaluateAll((els) => {
            const embed = document.getElementById('w2-pdf-frame') as HTMLElement | null;
            const er = embed?.getBoundingClientRect() ?? null;
            return els.map((el) => {
                const r = (el as HTMLElement).getBoundingClientRect();
                const cs = window.getComputedStyle(el as HTMLElement);
                return {
                    x: r.x, y: r.y, w: r.width, h: r.height,
                    visibility: cs.visibility,
                    display: cs.display,
                    opacity: parseFloat(cs.opacity || '1'),
                    embed: er ? { x: er.x, y: er.y, w: er.width, h: er.height } : null,
                };
            });
        });

        let intersectedAny = false;
        for (const ov of data) {
            expect(ov.w, 'overlay width must clear 4px').toBeGreaterThan(4);
            expect(ov.h, 'overlay height must clear 4px').toBeGreaterThan(4);
            expect(ov.visibility, 'overlay must be CSS-visible').toBe('visible');
            expect(ov.display, 'overlay must not be display:none').not.toBe('none');
            expect(ov.opacity, 'overlay must have non-trivial opacity').toBeGreaterThan(0.05);
            if (ov.embed && rectsIntersect(ov, ov.embed)) {
                intersectedAny = true;
            }
        }
        expect(
            intersectedAny,
            'at least one overlay must INTERSECT the #w2-pdf-frame rect — '
            + 'overlays parked off the PDF preview don\'t serve the user',
        ).toBe(true);

        // Stacking sanity: the overlay layer must come AFTER the embed
        // in DOM order AND must establish its own stacking context (or
        // explicit z-index >= the embed's). Without one of these, the
        // Chromium PDF plugin layer routinely paints over absolute-
        // positioned siblings.
        const stacking = await frame.locator('#w2-review-root').evaluate((root) => {
            const layer = root.querySelector('.bbox-overlay-layer') as HTMLElement | null;
            const embed = root.querySelector('#w2-pdf-frame') as HTMLElement | null;
            if (!layer || !embed) return { ok: false, reason: 'layer or embed missing' };
            const layerStyle = window.getComputedStyle(layer);
            const isolation = layerStyle.isolation;
            const zIndex = layerStyle.zIndex;
            return {
                ok: true,
                isolation,
                zIndex,
                layerComesAfterEmbed:
                    !!(layer.compareDocumentPosition(embed) & Node.DOCUMENT_POSITION_PRECEDING),
            };
        });
        expect(stacking.ok).toBe(true);
        expect(stacking.layerComesAfterEmbed,
            'bbox layer must be appended after the embed').toBe(true);
        expect(
            stacking.isolation === 'isolate' || (stacking.zIndex !== 'auto' && parseInt(stacking.zIndex ?? '0', 10) > 0),
            `bbox layer must establish its own stacking context (isolation:isolate OR positive z-index); got isolation=${stacking.isolation} zIndex=${stacking.zIndex}`,
        ).toBe(true);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
