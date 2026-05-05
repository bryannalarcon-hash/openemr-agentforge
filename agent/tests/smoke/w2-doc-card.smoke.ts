/**
 * W2 — bugs #8/9/10 (screenshot-driven UX tests).
 *
 * The user reported THREE distinct symptoms in one session:
 *
 *   #8 (visual): "pink bounding box around the entire document". Confirmed
 *      via screenshot diagnostic — the left PDF preview pane is empty
 *      because Chromium's native PDF viewer leaves contentDocument.body
 *      at 0 bytes; the user's browser fills the empty area with a
 *      placeholder color.
 *
 *   #9 (no doc card): After "Accept for conversation", the chat panel
 *      shows zero indication that a document was attached. No
 *      [data-w2-attached-doc] element, no system note. The user has no
 *      way to click back to the source PDF.
 *
 *  #10 (agent ignores doc): Asking the model to "summarize the lab
 *      document I just attached" returns "no doc was uploaded". The
 *      session-scoped extraction in Redis isn't injected into the LLM
 *      context.
 *
 * Per user request, this spec takes a screenshot at every stage so a
 * sub-agent can visually verify the state in addition to the DOM probe.
 * Screenshots land under tests/smoke/screenshots/<test-name>/<stage>.png
 * (gitignored via .gitignore /tests/smoke/screenshots/).
 *
 * Run from agent/ (after starting the local stack):
 *   OPENEMR_BASE_URL=https://localhost:9300 \
 *   W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
 *     npx playwright test tests/smoke/w2-doc-card.smoke.ts \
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

function uniquePrefix(): string {
    return `w2-doccard-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-doccard-'));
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

/** Seed pid used to pin a known patient via demographics.php?set_pid.
 *  Mirrors w2-upload-flows.smoke.ts — both test files share the
 *  assumption that pid=1 exists after init-sites.sh seed. */
const SEED_PATIENT_PID = 1;

async function login(page: Page): Promise<void> {
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', CHEN_USER);
    await page.fill('input[name="clearPass"]', CHEN_PASS);
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/main\.php/, { timeout: 15_000 });
}

/** Pin a known seed patient before opening the panel. dr_chen's
 *  scheduled patients age out as the simulated date drifts past the
 *  seeded appointment range, so we no longer rely on the auto-pinned
 *  schedule for the openPanel readiness signal. */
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
    // Test seam — route /extract through the agent's stub extractor so
    // smoke runs are deterministic and don't burn real Anthropic spend
    // on every CI iteration. The agent gate (EXTRACT_TEST_OVERRIDE=allow)
    // and upload.php gate (cleanup-token check) keep this safe in prod.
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

// ─── Bug #8 — PDF preview pane is visually populated, not blank ─────────────

test('bug-#8: PDF preview pane renders visible content (not a blank pane)', async ({ page }) => {
    const dir = screenshotDir('bug-8-pdf-preview-pane');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);
    await snap(page, dir, '01-panel-loaded');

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
        await page.waitForTimeout(2_500); // allow PDF embed to load
        await snap(page, dir, '02-modal-open');

        // Probe via locator-evaluate (FrameLocator has no .evaluate; we
        // run inside the iframe by evaluating against `body` there).
        const leftPaneState = await frame.locator('body').evaluate((bodyEl) => {
            const doc = bodyEl.ownerDocument;
            const root = doc.getElementById('w2-review-root');
            const left = root?.querySelector('.pane.left') as HTMLElement | null;
            if (!left) return { hasLeft: false } as const;
            const rect = left.getBoundingClientRect();
            // Find the FIRST PDF-rendering element inside the left pane.
            const candidates: HTMLElement[] = Array.from(
                left.querySelectorAll('iframe, embed, object, canvas'),
            ) as HTMLElement[];
            const visibleEmbed = candidates.find((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 50 && r.height > 50;
            });
            return {
                hasLeft: true,
                width: rect.width,
                height: rect.height,
                embedTag: visibleEmbed?.tagName ?? '',
                embedW: visibleEmbed?.getBoundingClientRect().width ?? 0,
                embedH: visibleEmbed?.getBoundingClientRect().height ?? 0,
                embedSrc: (visibleEmbed as HTMLIFrameElement | HTMLEmbedElement | null)?.src ?? '',
            };
        });

        expect(leftPaneState.hasLeft, 'review modal must have a left pane').toBe(true);
        expect(leftPaneState.embedTag, 'left pane must contain a PDF embed/iframe/object').not.toBe('');
        // NB: in headless Chromium, the PDF plugin is disabled by default and
        // <embed type="application/pdf"> renders a "Couldn't load plugin"
        // placeholder. The element STILL has full dimensions, and the user's
        // normal Chrome renders fine. We assert structure (element exists,
        // sized) and on the network layer (controller.php response) — visual
        // PDF rendering can't be verified in headless.
        expect(leftPaneState.embedW, 'PDF embed must have visible width').toBeGreaterThan(50);
        expect(leftPaneState.embedH, 'PDF embed must have visible height').toBeGreaterThan(50);
        // The src must include `as_file=true` so the controller streams a
        // real application/pdf body (not the inline-viewer HTML wrapper
        // that produced the "blank/pink" pane in user reports).
        expect(leftPaneState.embedSrc, 'embed src must use as_file=true for inline PDF').toContain('as_file=true');

        // Background-color sweep on the left pane's DOM (panel itself +
        // descendants). No element should declare a pink fill — the user's
        // pink symptom came from the empty-content placeholder, not from
        // our CSS.
        const pinkSweep = await frame.locator('body').evaluate((bodyEl) => {
            const doc = bodyEl.ownerDocument;
            const left = doc.querySelector('#w2-review-root .pane.left') as HTMLElement | null;
            if (!left) return { found: 0, samples: [] };
            const seen: string[] = [];
            const walk = (el: Element, depth: number) => {
                if (depth > 4) return;
                const cs = (doc.defaultView ?? window).getComputedStyle(el as HTMLElement);
                seen.push(cs.backgroundColor);
                Array.from(el.children).forEach((c) => walk(c, depth + 1));
            };
            walk(left, 0);
            const isPink = (rgb: string) => {
                const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
                if (!m) return false;
                const r = Number(m[1]); const g = Number(m[2]); const b = Number(m[3]);
                return r >= 180 && g <= 180 && b >= 100 && r > g;
            };
            const samples = seen.filter(isPink);
            return { found: samples.length, samples };
        });
        expect(pinkSweep.found, `left pane shows pink computed-bg colors: ${JSON.stringify(pinkSweep.samples)}`).toBe(0);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

// ─── Bug #9 — accept_session shows a clickable doc card in the chat ─────────

test('bug-#9: accept_session adds a clickable doc card beneath the chat', async ({ page }) => {
    const dir = screenshotDir('bug-9-doc-card');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);
    await snap(page, dir, '01-panel-loaded');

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
        await snap(page, dir, '02-modal-open');

        // Click "Accept for conversation" and wait for the outcome
        // postMessage to land in the parent window (panel.js's handler
        // closes the modal AND injects the doc card on this event). The
        // postMessage event is more reliable than the modal-hidden
        // attribute because review.js posts it AFTER the server outcome
        // is committed.
        const outcomePromise = page.evaluate(
            () => new Promise<{ action: string; status: number; document_id: string }>((resolve) => {
                const handler = (ev: MessageEvent) => {
                    const data = ev.data as { type?: string; action?: string; status?: number; document_id?: string };
                    if (data && data.type === 'w2-review-outcome') {
                        window.removeEventListener('message', handler);
                        resolve({
                            action: String(data.action ?? ''),
                            status: Number(data.status ?? 0),
                            document_id: String(data.document_id ?? ''),
                        });
                    }
                };
                window.addEventListener('message', handler);
                setTimeout(() => {
                    window.removeEventListener('message', handler);
                    resolve({ action: '__timeout__', status: 0, document_id: '' });
                }, 20_000);
            }),
        );
        await frame.locator('.action.accept-conv').click();
        const outcome = await outcomePromise;
        expect(outcome.action, 'expected w2-review-outcome=accept_session').toBe('accept_session');
        expect(outcome.status, 'review.php submit must succeed').toBe(200);
        expect(outcome.document_id, 'outcome must carry document_id for the doc card').toBeTruthy();
        await snap(page, dir, '03-after-accept-conv');

        // After accept_session, the chat MUST surface a clickable doc card.
        // Selector contract: `[data-w2-attached-doc]` on the card root, with
        // `data-w2-attached-doc` carrying the document id. Click opens a
        // source-doc modal (selector `#w2-doc-modal:not([hidden])`).
        const card = page.locator('[data-w2-attached-doc]');
        await card.waitFor({ state: 'visible', timeout: 10_000 });
        const docId = await card.getAttribute('data-w2-attached-doc');
        expect(docId, 'doc card must carry data-w2-attached-doc with the document id').toBeTruthy();
        expect(/^\d+$/.test(docId ?? ''), `data-w2-attached-doc must be an integer doc id (was "${docId}")`).toBe(true);

        // Click the card → source-doc modal opens (overlay or covering iframe).
        await card.click();
        const docModal = page.locator('#w2-doc-modal:not([hidden])');
        await docModal.waitFor({ state: 'visible', timeout: 5_000 });
        await snap(page, dir, '04-doc-modal-open');

        // The doc modal must include an iframe/embed pointing at the
        // controller URL for that document.
        const modalEmbedSrc = await docModal.evaluate((el) => {
            const ifr = el.querySelector('iframe, embed') as HTMLIFrameElement | HTMLEmbedElement | null;
            return ifr?.getAttribute('src') ?? '';
        });
        expect(modalEmbedSrc, 'doc modal must contain a PDF embed/iframe with src').toBeTruthy();
        expect(modalEmbedSrc).toMatch(/controller\.php\?document.*retrieve/);

        // Close button must actually hide the modal. The original CSS
        // selector `#w2-review-modal[hidden]` only set display:none on
        // the review modal — `.w2-modal { display:flex }` won over the
        // [hidden] UA default for `#w2-doc-modal`, so clicking ×
        // appeared to do nothing. Assert both the [hidden] attribute
        // AND computed visibility flip after the click.
        await page.locator('#w2-doc-modal [data-w2-doc-close]').click();
        await page.waitForFunction(
            () => {
                const m = document.getElementById('w2-doc-modal');
                if (!m) return false;
                if (!m.hasAttribute('hidden')) return false;
                const cs = window.getComputedStyle(m);
                return cs.display === 'none';
            },
            null,
            { timeout: 5_000 },
        );

        // Backdrop click should also dismiss. Re-open the modal and
        // dispatch a programmatic click on the backdrop element — a
        // physical click is intercepted by the PDF embed inside the
        // panel, which is fine in normal use because the backdrop
        // sits behind the panel; the dispatch is the right way to
        // verify the close-handler wiring without fighting the embed
        // for pointer events.
        await card.click();
        await docModal.waitFor({ state: 'visible', timeout: 5_000 });
        await page.evaluate(() => {
            const el = document.querySelector('#w2-doc-modal [data-w2-doc-backdrop]') as HTMLElement | null;
            el?.click();
        });
        await page.waitForFunction(
            () => {
                const m = document.getElementById('w2-doc-modal');
                if (!m) return false;
                const cs = window.getComputedStyle(m);
                return cs.display === 'none';
            },
            null,
            { timeout: 5_000 },
        );
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

// ─── Bug #10 — agent sees the session-scoped doc on chat ────────────────────

test('bug-#10: agent has session-scoped doc context in chat replies', async ({ page }) => {
    const dir = screenshotDir('bug-10-chat-context');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);
    await snap(page, dir, '01-panel-loaded');

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    try {
        // Upload the doc.
        const upload = await Promise.all([
            page.waitForResponse(
                (r) => r.url().includes('/oe-module-clinical-copilot/public/upload.php')
                    && r.request().method() === 'POST',
                { timeout: 30_000 },
            ),
            page.setInputFiles('#w2-upload-input', fixturePath),
        ]).then(([resp]) => resp.json() as Promise<{
            status: string;
            data?: { pending_id?: number; document_id?: string };
        }>);
        expect(upload.status).toBe('ok');
        expect(upload.data?.pending_id).toBeGreaterThan(0);

        // Seed extraction so the agent has something concrete to reference
        // (without this, even a fixed agent has nothing to summarize).
        if (CLEANUP_TOKEN && upload.data?.pending_id) {
            await page.request.post(
                '/interface/modules/custom_modules/oe-module-clinical-copilot/public/w2-test-seed.php',
                {
                    headers: {
                        'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
                        'Content-Type': 'application/json',
                    },
                    data: JSON.stringify({
                        pending_id: upload.data.pending_id,
                        extraction_json: {
                            schema_version: 'lab_pdf.v1',
                            fields: [
                                {
                                    test_name: 'Hemoglobin',
                                    value: 11.2,
                                    unit: 'g/dL',
                                    abnormal_flag: 'low',
                                    collection_date: '2026-04-22',
                                    citation: {
                                        source_type: 'document',
                                        source_id: String(upload.data.document_id ?? ''),
                                        page_or_section: 'p.1',
                                        field_or_chunk_id: 'cbc_row_1',
                                        quote_or_value: 'Hemoglobin 11.2 g/dL',
                                    },
                                    extraction_confidence: 0.94,
                                },
                            ],
                            validation_errors: [],
                        },
                    }),
                },
            );
        }

        // Re-open the modal so review.js sees the seeded extraction, then
        // accept-for-conversation so the extraction lands in Redis.
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        await page.evaluate(() => {
            const w = window as unknown as { __W2_TEST?: { closeModal?: () => void } };
            w.__W2_TEST?.closeModal?.();
        });
        await page.evaluate((id) => {
            const w = window as unknown as { __W2_TEST?: { openReviewModal?: (n: number) => void } };
            w.__W2_TEST?.openReviewModal?.(id);
        }, upload.data!.pending_id);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });

        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

        // Same outcome-listener pattern as bug-#9: wait on the postMessage
        // detail (more reliable than the modal-hidden attribute).
        const outcomePromise = page.evaluate(
            () => new Promise<{ action: string; status: number }>((resolve) => {
                const handler = (ev: MessageEvent) => {
                    const data = ev.data as { type?: string; action?: string; status?: number };
                    if (data && data.type === 'w2-review-outcome') {
                        window.removeEventListener('message', handler);
                        resolve({ action: String(data.action ?? ''), status: Number(data.status ?? 0) });
                    }
                };
                window.addEventListener('message', handler);
                setTimeout(() => {
                    window.removeEventListener('message', handler);
                    resolve({ action: '__timeout__', status: 0 });
                }, 20_000);
            }),
        );
        await frame.locator('.action.accept-conv').click();
        const outcome = await outcomePromise;
        expect(outcome.action, 'expected accept_session outcome from review.php').toBe('accept_session');
        expect(outcome.status, 'review.php submit must succeed').toBe(200);
        await snap(page, dir, '02-after-accept-conv');

        // Send the chat.
        await page.locator('#chat-input').fill('Please summarize the lab document I just attached.');
        await page.locator('#send-button').click();

        // Wait for an assistant reply (any element matching .chat-message
        // with role assistant, OR a [data-testid="assistant-bubble"]).
        await page.waitForFunction(
            () => {
                const bubbles = document.querySelectorAll(
                    '[data-testid="assistant-bubble"], .chat-message--assistant, .copilot-msg__bubble--assistant',
                );
                if (bubbles.length === 0) return false;
                const last = bubbles[bubbles.length - 1] as HTMLElement;
                return (last.innerText ?? '').trim().length > 30;
            },
            null,
            { timeout: 90_000 },
        );
        await snap(page, dir, '03-after-chat');

        const replyText = await page.evaluate(() => {
            const bubbles = document.querySelectorAll(
                '[data-testid="assistant-bubble"], .chat-message--assistant, .copilot-msg__bubble--assistant',
            );
            const last = bubbles[bubbles.length - 1] as HTMLElement | undefined;
            return (last?.innerText ?? '').trim();
        });

        // The reply MUST acknowledge the document — it should NOT be a
        // refusal claiming no doc was attached, and SHOULD include some
        // signal of the seeded content (Hemoglobin / 11.2 / g/dL / low /
        // attached / lab) so we know the session extraction reached the
        // agent's context.
        expect(replyText, 'assistant reply must be non-empty').not.toBe('');
        const refused = /no (?:document|doc|file|attachment)\s+(?:was\s+)?(?:uploaded|attached|provided)/i.test(replyText)
            || /i (?:do\s+not|don'?t)\s+see\s+(?:any|a)\s+(?:document|doc|file|attachment)/i.test(replyText);
        expect(refused, `agent must NOT refuse with "no doc"; reply was: ${replyText.slice(0, 300)}`).toBe(false);
        const mentionsDoc = /hemoglobin|11\.2|g\/dL|attached|lab|document/i.test(replyText);
        expect(mentionsDoc, `agent must reference the attached doc content; reply was: ${replyText.slice(0, 300)}`).toBe(true);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
