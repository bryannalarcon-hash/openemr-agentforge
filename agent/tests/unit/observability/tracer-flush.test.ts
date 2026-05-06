/**
 * Bug: Langfuse shows no new logs even though `LANGFUSE_BASE_URL` is set
 * and the agent is processing /chat turns.
 *
 * The user reports they cannot verify the supervisor / RAG path because
 * its traces never appear in the Langfuse UI. This test pins down the
 * load-bearing assertion: when `tracer.trace(...)` completes, the
 * Langfuse SDK MUST have sent at least one POST request to its
 * ingestion endpoint by the time the trace promise resolves.
 *
 * Setup:
 *   1. Start an in-process HTTP server on localhost. Captures every
 *      request body so the test can assert what the SDK sent.
 *   2. Build a real LangfuseTracer pointed at the mock server.
 *   3. Drive a representative chat-turn shape:
 *        tracer.trace('http.POST /chat', async () => {
 *          await tracer.span('supervisor', async () => {
 *            await tracer.generationFrame({...}, async () => {});
 *          });
 *        });
 *   4. After tracer.trace resolves, assert the mock saw ≥ 1 POST.
 *
 * Failure mode this catches: `tracer.trace`'s `finally` block fires
 * `void this._client.flushAsync()` (fire-and-forget). If the agent's
 * /chat response closes before flushAsync's HTTP request completes,
 * Langfuse never sees the trace. The user-visible symptom is
 * "no traces appearing".
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { buildTracer } from '../../../src/observability/tracer.ts';

interface MockServer {
    readonly url: string;
    readonly requests: { path: string; bodyLen: number; bodyText: string }[];
    close: () => Promise<void>;
}

async function startMockLangfuse(): Promise<MockServer> {
    const requests: MockServer['requests'] = [];
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
            const bodyText = Buffer.concat(chunks).toString('utf8');
            requests.push({ path: req.url ?? '', bodyLen: bodyText.length, bodyText });
            res.statusCode = 207; // Langfuse's batch-ingest status
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify({ successes: [], errors: [] }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () =>
            new Promise<void>((resolve) => {
                server.close(() => resolve());
            }),
    };
}

test('tracer.trace must flush at least one ingestion request to Langfuse before resolving', async () => {
    const mock = await startMockLangfuse();
    try {
        const tracer = buildTracer({
            LANGFUSE_BASE_URL: mock.url,
            LANGFUSE_PUBLIC_KEY: 'pk-test',
            LANGFUSE_SECRET_KEY: 'sk-test',
        });

        // Representative chat-turn shape — same calls the supervisor produces.
        await tracer.trace('http.POST /chat', async () => {
            await tracer.span('supervisor', async () => {
                await tracer.generationFrame(
                    {
                        name: 'llm-call',
                        model: 'claude-haiku-4-5-20251001',
                        input: { messages: 1 },
                        output: { blocks: 1 },
                        inputTokens: 10,
                        outputTokens: 5,
                    },
                    async () => undefined,
                );
            });
        });

        // The SDK's flushAsync may complete on the microtask after
        // trace() resolves. Give it a generous-but-bounded budget so a
        // working code path passes deterministically. If the trace was
        // truly fire-and-forget without await, the request will arrive
        // later — that's still acceptable; the load-bearing assertion
        // is "by the time tracer.trace's caller has had a chance to
        // 'send the response', the network call has been made or is
        // unmistakably in flight".
        const deadline = Date.now() + 5_000;
        while (mock.requests.length === 0 && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
        }

        assert.ok(
            mock.requests.length > 0,
            `Langfuse SDK did NOT POST to the ingestion endpoint. ` +
                `tracer.trace returned but no request was made within 5s. ` +
                `This is the production symptom: traces never appear in Langfuse. ` +
                `Mock URL was ${mock.url}; received 0 requests.`,
        );
        // Sanity: payload should reference the supervisor span we created.
        const allBodies = mock.requests.map((r) => r.bodyText).join('\n');
        assert.match(
            allBodies,
            /supervisor/,
            `expected at least one POST body to mention "supervisor"; got: ${allBodies.slice(0, 400)}…`,
        );
        assert.match(
            allBodies,
            /llm-call/,
            'expected at least one POST body to mention the llm-call generation',
        );
    } finally {
        await mock.close();
    }
});

test('tracer.trace flush must complete BEFORE its returned promise resolves (no fire-and-forget loss)', async () => {
    // Stricter check: by the time `await tracer.trace(...)` returns,
    // the ingestion POST must already be visible at the mock — no
    // post-resolve polling. This catches the production race where the
    // /chat response closes the agent → Express connection right after
    // tracer.trace settles, leaving the flush queued but unsent.
    const mock = await startMockLangfuse();
    try {
        const tracer = buildTracer({
            LANGFUSE_BASE_URL: mock.url,
            LANGFUSE_PUBLIC_KEY: 'pk-test',
            LANGFUSE_SECRET_KEY: 'sk-test',
        });
        await tracer.trace('http.POST /chat', async () => {
            await tracer.span('supervisor', async () => undefined);
        });
        // No sleep, no polling — assert immediately.
        assert.ok(
            mock.requests.length > 0,
            `tracer.trace resolved with NO ingestion request observed. ` +
                `flushAsync is fire-and-forget; the request is in flight but ` +
                `the resolve happened before the network round-trip. ` +
                `In production this means the response can close + the next ` +
                `request can arrive before the flush ever sends. ` +
                `Fix: await this._client.flushAsync() in tracer.trace's finally.`,
        );
    } finally {
        await mock.close();
    }
});
