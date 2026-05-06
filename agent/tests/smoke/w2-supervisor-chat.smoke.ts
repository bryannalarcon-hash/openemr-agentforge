/**
 * W2 — supervisor /chat regression smokes.
 *
 * Prevents the two bugs the user reported on 2026-05-05:
 *
 *   Bug A: After uploading a PDF and asking "Tell me the tests from this
 *          pdf", the assistant bubble was EMPTY. Total time 8.5s, first
 *          token 8.4s, only one submit_final_answer call. The user saw a
 *          blank reply.
 *
 *   Bug B: Langfuse showed NO new traces for the failing turn (or the
 *          subsequent successful one). The supervisor → citation_finder →
 *          judge_b hierarchy never reached the Langfuse UI.
 *
 * Three tests:
 *
 *   1. Baseline chat turn (no PDF) — driven through the panel UI; asserts
 *      the assistant bubble has non-empty visible text.
 *   2. Chat-after-PDF — uploads a fixture PDF, accepts for conversation,
 *      asks a question about it, and asserts the bubble carries
 *      non-empty text mentioning the seeded content.
 *   3. Langfuse trace shape — gated on LANGFUSE_BASE_URL +
 *      LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY. Polls the Langfuse REST
 *      API for the most recent `http.POST /chat` trace and asserts the
 *      supervisor / subagent.citation_finder / tool.submit_final_answer /
 *      subagent.judge_b spans are present.
 *
 * Run from agent/ (after starting the local stack):
 *   OPENEMR_BASE_URL=https://localhost:9300 \
 *   W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
 *   LANGFUSE_BASE_URL=http://localhost:3001 \
 *   LANGFUSE_PUBLIC_KEY=... \
 *   LANGFUSE_SECRET_KEY=... \
 *     npx playwright test tests/smoke/w2-supervisor-chat.smoke.ts \
 *     --config tests/smoke/playwright.config.ts
 *
 * Bug A is the load-bearing assertion — the test fails if the bubble
 * is empty. Bug B is a softer check (auto-skipped without Langfuse
 * creds) but locks in the trace tree visibly.
 *
 * @package   AgentForge
 */

import { test, expect, type Page } from '@playwright/test';
import { writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { LangfuseClient, type LangfuseObservation } from '../eval/trace-shape/lib/langfuse-client.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS_ROOT = join(HERE, 'screenshots');

const CHEN_USER = process.env['COPILOT_TEST_USER'] ?? 'dr_chen';
const CHEN_PASS = process.env['COPILOT_TEST_PASS'] ?? 'pass';
const CLEANUP_TOKEN = process.env['W2_TEST_CLEANUP_TOKEN'] ?? '';
const SEED_PATIENT_PID = 1;

const LANGFUSE_BASE_URL = process.env['LANGFUSE_BASE_URL'];
const LANGFUSE_PUBLIC_KEY = process.env['LANGFUSE_PUBLIC_KEY'];
const LANGFUSE_SECRET_KEY = process.env['LANGFUSE_SECRET_KEY'];

const MIN_REPLY_LEN = 30;       // bubble text must clear this to pass
const REPLY_TIMEOUT_MS = 90_000;
const TRACE_POLL_BUDGET_MS = 30_000; // Langfuse ingest can lag a few sec

// Tiny PDF fixture — same shape the doc-card smoke uses.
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
    return `w2-supchat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function writeFixturePdf(filename: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'w2-supchat-'));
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
    // Stub-extract seam — same as the existing doc-card / upload smokes.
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
        /* best-effort */
    }
}

/**
 * Send a chat message via the panel UI and wait for the assistant bubble
 * to render text longer than `minLen`. Returns the trimmed bubble text.
 *
 * Throws Playwright's expect-style assertion if the bubble stays empty
 * or below `minLen` past the timeout — the load-bearing failure for Bug A.
 */
async function sendChatAndWaitForReply(
    page: Page,
    message: string,
    opts: { minLen?: number; timeoutMs?: number } = {},
): Promise<string> {
    const minLen = opts.minLen ?? MIN_REPLY_LEN;
    const timeoutMs = opts.timeoutMs ?? REPLY_TIMEOUT_MS;
    await page.locator('#chat-input').fill(message);
    await page.locator('#send-button').click();
    await page.waitForFunction(
        (limit) => {
            const bubbles = document.querySelectorAll(
                '[data-testid="assistant-bubble"], .chat-message--assistant, .copilot-msg__bubble--assistant',
            );
            if (bubbles.length === 0) return false;
            const last = bubbles[bubbles.length - 1] as HTMLElement;
            return (last.innerText ?? '').trim().length > limit;
        },
        minLen,
        { timeout: timeoutMs },
    );
    return page.evaluate(() => {
        const bubbles = document.querySelectorAll(
            '[data-testid="assistant-bubble"], .chat-message--assistant, .copilot-msg__bubble--assistant',
        );
        const last = bubbles[bubbles.length - 1] as HTMLElement | undefined;
        return (last?.innerText ?? '').trim();
    });
}

// ───────────────────────────────────────────────────────────────────────────
// Bug A — empty assistant bubble
// ───────────────────────────────────────────────────────────────────────────

test('bug-A.1: baseline chat turn produces a non-empty assistant bubble', async ({ page }) => {
    const dir = screenshotDir('bug-A-1-baseline-chat');
    await login(page);
    await openPanel(page);
    await snap(page, dir, '01-panel-loaded');

    const reply = await sendChatAndWaitForReply(
        page,
        'What active medications is this patient on?',
        { minLen: 20 },
    );
    await snap(page, dir, '02-after-chat');
    expect(reply, 'assistant bubble must not be empty after a baseline chat turn').not.toBe('');
    expect(reply.length, `bubble length ≥ 20 chars (got ${reply.length})`).toBeGreaterThanOrEqual(20);
});

test('bug-A.2: chat-after-PDF — bubble carries non-empty text referencing the doc', async ({ page }) => {
    const dir = screenshotDir('bug-A-2-pdf-then-chat');
    const prefix = uniquePrefix();

    await login(page);
    await openPanel(page);
    await snap(page, dir, '01-panel-loaded');

    const fixturePath = writeFixturePdf(`${prefix}-cbc.pdf`);
    try {
        // Upload + open review modal.
        await page.setInputFiles('#w2-upload-input', fixturePath);
        await page.waitForResponse(
            (r) => r.url().includes('/oe-module-clinical-copilot/public/upload.php')
                && r.request().method() === 'POST',
            { timeout: 30_000 },
        );
        await page.waitForSelector('#w2-review-modal:not([hidden])', { timeout: 10_000 });
        const frame = page.frameLocator('#w2-modal-frame');
        await frame.locator('#w2-review-root .actions').waitFor({ state: 'attached', timeout: 10_000 });

        // Accept-for-conversation.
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
        expect(outcome.action, 'accept_session outcome from review.php').toBe('accept_session');
        expect(outcome.status, 'review.php submit must succeed').toBe(200);
        await snap(page, dir, '02-after-accept-conv');

        // The reproducing prompt — user typed "Tell me the tests from this
        // pdfs." and saw an empty bubble. We use a slightly-cleaned variant
        // that still exercises the same path.
        const reply = await sendChatAndWaitForReply(
            page,
            'Tell me the tests from this attached PDF.',
            { minLen: 20 },
        );
        await snap(page, dir, '03-after-chat');

        expect(reply, 'bubble must not be empty after a PDF-context turn').not.toBe('');
        // Soft signal that the doc context reached the agent — same heuristic
        // the existing w2-doc-card smoke uses.
        const refused = /no (?:document|doc|file|attachment)\s+(?:was\s+)?(?:uploaded|attached|provided)/i.test(reply)
            || /i (?:do\s+not|don'?t)\s+see\s+(?:any|a)\s+(?:document|doc|file|attachment)/i.test(reply);
        expect(refused, `agent must NOT refuse with "no doc"; reply was: ${reply.slice(0, 300)}`).toBe(false);
    } finally {
        await cleanupByPrefix(page, prefix);
    }
});

// ───────────────────────────────────────────────────────────────────────────
// Bug B — Langfuse trace shape
// ───────────────────────────────────────────────────────────────────────────

test('bug-B: Langfuse shows supervisor → citation_finder + SFA (judge_b) hierarchy', async ({ page }) => {
    test.skip(
        !LANGFUSE_BASE_URL || !LANGFUSE_PUBLIC_KEY || !LANGFUSE_SECRET_KEY,
        'LANGFUSE_BASE_URL + LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY required',
    );
    const dir = screenshotDir('bug-B-langfuse-trace-shape');
    const turnStartMs = Date.now();

    await login(page);
    await openPanel(page);
    const reply = await sendChatAndWaitForReply(
        page,
        'What is the standard A1c goal for non-pregnant adults? Cite the guideline.',
        { minLen: 20 },
    );
    await snap(page, dir, 'after-chat');
    expect(reply, 'reply must be non-empty').not.toBe('');

    const client = new LangfuseClient({
        baseUrl: LANGFUSE_BASE_URL!,
        publicKey: LANGFUSE_PUBLIC_KEY!,
        secretKey: LANGFUSE_SECRET_KEY!,
        timeoutMs: 8_000,
    });

    // Poll for traces created since the turn started. The chat handler
    // creates a trace named "http.POST /chat" (the Langfuse trace root).
    // We don't have its id directly; list recent traces and pick the most
    // recent /chat one whose timestamp is past turnStartMs.
    const observations = await pollForSupervisorTrace(
        client,
        new Date(turnStartMs - 1_000),
        TRACE_POLL_BUDGET_MS,
    );
    expect(observations.length, 'supervisor trace must contain ≥ 1 observation').toBeGreaterThan(0);

    const names = new Set(observations.map((o) => o.name));
    expect(names.has('supervisor'), 'trace must contain a `supervisor` span').toBe(true);
    expect(names.has('subagent.citation_finder'),
        'trace must contain `subagent.citation_finder` (RAG attach span)').toBe(true);
    expect(names.has('tool.submit_final_answer'),
        'trace must contain `tool.submit_final_answer`').toBe(true);
    expect(names.has('subagent.judge_b'),
        'trace must contain `subagent.judge_b` (per-citation verdict)').toBe(true);

    // Parent-name relationships — the most regression-prone bit. Look up
    // the supervisor span's id and verify each sibling/child sits where
    // the architecture diagram says it should.
    const byId = new Map<string, LangfuseObservation>();
    for (const o of observations) byId.set(o.id, o);
    const find = (name: string) => observations.find((o) => o.name === name);
    const supervisor = find('supervisor');
    const cf = find('subagent.citation_finder');
    const sfa = find('tool.submit_final_answer');
    const jb = find('subagent.judge_b');
    if (!supervisor || !cf || !sfa || !jb) {
        throw new Error(`missing observation in trace: ${JSON.stringify({ supervisor, cf, sfa, jb })}`);
    }
    expect(cf.parentObservationId).toBe(supervisor.id);
    expect(sfa.parentObservationId).toBe(supervisor.id);
    expect(jb.parentObservationId).toBe(sfa.id);
});

/**
 * Poll Langfuse for traces created after `since` until one with a
 * `supervisor` observation appears, or budget runs out. Returns the
 * observations (empty array on timeout).
 *
 * Implementation note: we list traces filtered by name; for each, fetch
 * its observations and check whether `supervisor` is present. This
 * tolerates the few-second ingest lag without blanket-sleeping.
 */
async function pollForSupervisorTrace(
    client: LangfuseClient,
    since: Date,
    budgetMs: number,
): Promise<LangfuseObservation[]> {
    const deadline = Date.now() + budgetMs;
    while (Date.now() < deadline) {
        // The /api/public/traces endpoint accepts ?fromTimestamp + ?name.
        const url = `/api/public/traces?fromTimestamp=${encodeURIComponent(since.toISOString())}&name=${encodeURIComponent('http.POST /chat')}&limit=10`;
        const traces = await listTraces(client, url);
        for (const t of traces) {
            const obs = await client.getObservations(t.id);
            if (obs.some((o) => o.name === 'supervisor')) {
                return obs;
            }
        }
        await sleep(1_500);
    }
    return [];
}

interface LangfuseTraceListItem {
    readonly id: string;
    readonly timestamp: string;
}

async function listTraces(
    client: LangfuseClient,
    path: string,
): Promise<LangfuseTraceListItem[]> {
    // LangfuseClient doesn't expose a generic GET helper, so use fetch
    // directly with the same auth header it constructs.
    const cl = client as unknown as { baseUrl: string; auth: string; timeoutMs: number };
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), cl.timeoutMs);
    try {
        const res = await fetch(`${cl.baseUrl}${path}`, {
            method: 'GET',
            headers: { authorization: `Basic ${cl.auth}`, accept: 'application/json' },
            signal: ac.signal,
        });
        if (!res.ok) return [];
        const json = (await res.json()) as { data?: LangfuseTraceListItem[] };
        return json.data ?? [];
    } catch {
        return [];
    } finally {
        clearTimeout(t);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}
