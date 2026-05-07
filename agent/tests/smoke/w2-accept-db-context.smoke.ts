/**
 * W2 — accept_db must surface the doc to BOTH the chat panel AND the
 * agent's session-store, AND the doc card label must show the
 * uploaded filename (not "{docType} (id N)").
 *
 * Two regressions reported by the user 2026-05-07:
 *
 *   1. After clicking "Accept (write to chart)" the clickable doc card
 *      in the chat log labels itself "lab_pdf (id 2871)" instead of the
 *      original filename. The user uploaded "p01-chen-lipid-panel.pdf"
 *      and expects to see that name.
 *
 *   2. After accept_db, the agent doesn't know about the document at
 *      all — asking "tell me about the docs i uploaded" gets a generic
 *      I-don't-have-that-info reply. The session-store mirror that
 *      accept_session does is missing on accept_db, AND panel.js
 *      doesn't add the doc to conversationAttachedDocs (which would
 *      otherwise carry it on subsequent /chat turns).
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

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
    return `w2-acdbctx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    await page.waitForFunction((expected) => {
        const w = window as unknown as { __W2_DEBUG_INT_PID?: string };
        return w.__W2_DEBUG_INT_PID === String(expected);
    }, SEED_PATIENT_PID, { timeout: 15_000 });
    await page.evaluate((token) => {
        const w = window as unknown as { __W2_TEST?: Record<string, unknown> };
        w.__W2_TEST = { ...(w.__W2_TEST ?? {}), extractMode: 'stub', testToken: token };
    }, CLEANUP_TOKEN);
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

test('after accept_db: doc card label shows uploaded filename, not "lab_pdf (id N)"', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await openPanel(page);
    const filename = `${prefix}-chen-lipid-panel.pdf`;

    try {
        // Upload via the live #w2-upload-input so the panel hits the
        // production code path.
        const fixturePath = (() => {
            const dir = mkdtempSync(join(tmpdir(), 'w2-acdbctx-'));
            const p = join(dir, filename);
            writeFileSync(p, MINIMAL_PDF);
            return p;
        })();

        await page.setInputFiles('#w2-upload-input', fixturePath);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });

        // Click the accept_db button via the iframe's review.js UI.
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });
        await frame.locator('.action.accept-db').click();

        // Wait for the modal to close (process-and-remove on a 1-doc queue).
        await page.locator('#w2-review-modal').waitFor({ state: 'hidden', timeout: 10_000 });

        // Bug #1: the doc card must label itself with the uploaded
        // filename. Today it reads "lab_pdf (id 2871)" — an internal
        // doc-type identifier and the integer id, neither of which the
        // user uploaded.
        const card = page.locator('[data-w2-attached-doc]').first();
        await expect(card,
            'accept_db must render a clickable doc card in the chat log').toBeVisible({ timeout: 10_000 });
        const label = await card.locator('.w2-doc-card__label').textContent();
        expect(label,
            `card label must contain the uploaded filename. got="${label}"`)
            .toContain(filename);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('after accept_db: panel.js conversationAttachedDocs has the doc so chat-send body carries it', async ({ page }) => {
    const prefix = uniquePrefix();
    await login(page);
    await openPanel(page);
    const filename = `${prefix}-cbc.pdf`;

    try {
        const fixturePath = (() => {
            const dir = mkdtempSync(join(tmpdir(), 'w2-acdbctx-'));
            const p = join(dir, filename);
            writeFileSync(p, MINIMAL_PDF);
            return p;
        })();

        await page.setInputFiles('#w2-upload-input', fixturePath);
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 60_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });
        await frame.locator('.action.accept-db').click();
        await page.locator('#w2-review-modal').waitFor({ state: 'hidden', timeout: 10_000 });

        // Bug #2: after accept_db, conversationAttachedDocs must contain
        // an entry for this doc so the next chat /chat POST includes it
        // in `attachedDocs[]`. Today only accept_session populates the
        // map, so the agent has no idea the doc was added to the chart.
        const attached = await page.evaluate(() => {
            // conversationAttachedDocs is module-scoped; expose via a
            // test seam. If the seam doesn't exist yet, walk the doc-
            // card attribute as a proxy.
            const cards = document.querySelectorAll('[data-w2-attached-doc]');
            const out: Array<{ docId: string; docType: string }> = [];
            cards.forEach((el) => {
                out.push({
                    docId: el.getAttribute('data-w2-attached-doc') ?? '',
                    docType: el.getAttribute('data-w2-doc-type') ?? '',
                });
            });
            return out;
        });
        expect(attached.length,
            'accept_db must add a doc card to the chat log so the conversation knows about it')
            .toBeGreaterThanOrEqual(1);
        // The card carries the document_id; that's what panel.js uses
        // to thread `attachedDocs[]` into chat sends.
        expect(attached[0].docId, 'doc card must carry data-w2-attached-doc=<documentId>').toMatch(/^\d+$/);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

test('after accept_db: review.php response carries session.ok=true (mirror to agent session-store)', async ({ page }) => {
    // Belt-and-braces server-side check: review.php must mirror the
    // extraction into the agent's Redis session store on accept_db,
    // not just on accept_session. Without this, even if panel.js
    // sends `attachedDocs[]` in the chat body, chat.ts's
    // buildAttachmentContext finds nothing in the store and the LLM
    // gets no context about the doc.
    const prefix = uniquePrefix();
    await login(page);
    await openPanel(page);

    const csrf = await page.evaluate(() => {
        const w = window as unknown as { __COPILOT_CSRF_TOKEN__?: string };
        return w.__COPILOT_CSRF_TOKEN__ ?? '';
    });
    const buf = Buffer.from(MINIMAL_PDF);
    const conversationId = `conv-${prefix}`;

    try {
        const upResp = await page.request.post(
            '/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php',
            {
                headers: {
                    'X-CSRF-Token': csrf,
                    'X-W2-Extract-Mode': 'stub',
                    'X-W2-Test-Cleanup-Token': CLEANUP_TOKEN,
                },
                multipart: {
                    csrf_token_form: csrf,
                    patient_id: String(SEED_PATIENT_PID),
                    doc_type: 'lab_pdf',
                    conversation_id: conversationId,
                    file: { name: `${prefix}-cbc.pdf`, mimeType: 'application/pdf', buffer: buf },
                },
            },
        );
        const upJson = await upResp.json() as { status: string; data?: { pending_id?: number } };
        expect(upJson.status).toBe('ok');
        const pendingId = upJson.data?.pending_id;
        expect(pendingId).toBeTruthy();

        const submitResp = await page.request.post(
            '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?submit=1',
            {
                form: {
                    pending_id: String(pendingId),
                    action: 'accept_db',
                    conversation_id: conversationId,
                },
            },
        );
        const submitJson = await submitResp.json() as {
            status: string;
            session?: { attempted?: boolean; ok?: boolean };
            accept_db?: { ok?: boolean };
        };
        expect(submitJson.status).toBe('ok');
        expect(submitJson.accept_db?.ok, 'lab_pdf accept_db writer must succeed').toBe(true);
        // The fix: accept_db must ALSO mirror to the agent's session
        // store so chat.ts can fetch the extraction on later /chat
        // turns. Without this, only accept_session populates Redis.
        expect(submitJson.session?.attempted,
            'accept_db must attempt to mirror the extraction into the agent session store').toBe(true);
        expect(submitJson.session?.ok,
            `accept_db's session-store mirror must succeed. session=${JSON.stringify(submitJson.session)}`).toBe(true);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});
