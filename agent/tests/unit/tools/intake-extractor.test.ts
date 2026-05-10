/**
 * intake_extractor tool — unit tests.
 *
 * Pins the input/output shape and the conversation isolation invariant
 * (one conversation cannot read another conversation's documents).
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildIntakeExtractor } from '../../../src/tools/intake-extractor.ts';
import type {
    ExtractionResult,
    ExtractionSessionStore,
} from '../../../src/extraction/types.ts';
import type { ToolContext } from '../../../src/types/tools.ts';
import { patientId, userId, siteId } from '../../../src/types/ids.ts';

class InMemoryExtractionStore implements ExtractionSessionStore {
    private readonly store = new Map<string, ExtractionResult>();
    put({ conversationId, documentId, result }: { conversationId: string; documentId: string; result: ExtractionResult }): Promise<void> {
        this.store.set(`${conversationId}:${documentId}`, result);
        return Promise.resolve();
    }
    get({ conversationId, documentId }: { conversationId: string; documentId: string }): Promise<ExtractionResult | null> {
        return Promise.resolve(this.store.get(`${conversationId}:${documentId}`) ?? null);
    }
    clearConversation(): Promise<void> {
        return Promise.resolve();
    }
}

const stubCtx: ToolContext = {
    patientId: patientId('p-ix'),
    userId: userId('u-ix'),
    siteId: siteId('default'),
    authToken: 'tok',
    bundle: undefined as never,
    fhir: undefined as never,
    knowledge: undefined as never,
};

test('intake_extractor: list_documents=true returns the conversation\'s attached docs', async () => {
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [
            { documentId: 'doc-A', name: 'a1c-lab.pdf', docType: 'lab_pdf' },
            { documentId: 'doc-B', name: 'intake-form.pdf', docType: 'intake_form' },
        ],
    });
    const out = await tool.execute({ list_documents: true }, stubCtx);
    assert.equal(out.status, 'ok');
    assert.deepEqual(out.data, {
        documents: [
            { document_id: 'doc-A', filename: 'a1c-lab.pdf', doc_type: 'lab_pdf' },
            { document_id: 'doc-B', filename: 'intake-form.pdf', doc_type: 'intake_form' },
        ],
        count: 2,
    });
});

test('intake_extractor: document_id returns the persisted extraction', async () => {
    const store = new InMemoryExtractionStore();
    await store.put({
        conversationId: 'conv-1',
        documentId: 'doc-A',
        result: {
            documentId: 'doc-A',
            docType: 'lab_pdf',
            humanReviewed: true,
            tier: 'session',
            data: { fields: [{ name: 'A1c', value: '7.4', unit: '%' }] },
        },
    });
    const tool = buildIntakeExtractor({
        extractionStore: store,
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-A', name: 'a1c-lab.pdf', docType: 'lab_pdf' }],
    });
    const out = await tool.execute({ document_id: 'doc-A' }, stubCtx);
    assert.equal(out.status, 'ok');
    const data = out.data as Record<string, unknown>;
    assert.equal(data['document_id'], 'doc-A');
    assert.equal(data['doc_type'], 'lab_pdf');
    assert.equal(data['filename'], 'a1c-lab.pdf');
    assert.equal(data['human_reviewed'], true);
    assert.equal(data['tier'], 'session');
    assert.deepEqual(data['extraction'], { fields: [{ name: 'A1c', value: '7.4', unit: '%' }] });
});

test('intake_extractor: missing document → status not_found with helpful error', async () => {
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [],
    });
    const out = await tool.execute({ document_id: 'doc-not-here' }, stubCtx);
    assert.equal(out.status, 'not_found');
    assert.match(out.error ?? '', /No extraction found for document/);
    assert.match(out.error ?? '', /list_documents=true/);
});

test('intake_extractor: documents in a different conversation are NOT visible', async () => {
    // Conversation isolation invariant — the captured conversationId in
    // the tool's closure is the only authority. A document indexed under
    // conv-OTHER must not be reachable from conv-1's tool, even if the
    // LLM tries to pass its id directly.
    const store = new InMemoryExtractionStore();
    await store.put({
        conversationId: 'conv-OTHER',
        documentId: 'doc-X',
        result: {
            documentId: 'doc-X',
            docType: 'lab_pdf',
            humanReviewed: false,
            tier: 'session',
            data: { fields: [] },
        },
    });
    const tool = buildIntakeExtractor({
        extractionStore: store,
        conversationId: 'conv-1',
        attachedDocs: [],
    });
    const out = await tool.execute({ document_id: 'doc-X' }, stubCtx);
    assert.equal(out.status, 'not_found',
        'cross-conversation read MUST fail; the closure-captured conversationId is the boundary');
});

test('intake_extractor: input must include document_id OR list_documents=true', async () => {
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [],
    });
    const out = await tool.execute({}, stubCtx);
    assert.equal(out.status, 'error');
    assert.equal(out.error, 'invalid_input');
    const detail = (out.data as { detail?: string } | undefined)?.detail ?? '';
    assert.match(detail, /list_documents=true OR document_id/);
});

test('intake_extractor: list_documents on empty conversation → ok with count=0', async () => {
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [],
    });
    const out = await tool.execute({ list_documents: true }, stubCtx);
    assert.equal(out.status, 'ok');
    assert.deepEqual(out.data, { documents: [], count: 0 });
});

test('intake_extractor: tool definition has the canonical name + schema shape', () => {
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [],
    });
    assert.equal(tool.definition.name, 'intake_extractor');
    const schema = tool.definition.input_schema as { properties?: Record<string, unknown> };
    assert.ok(schema.properties);
    assert.ok('document_id' in schema.properties);
    assert.ok('list_documents' in schema.properties);
});

// ─── Q7: tier-3 VLM cold path on Redis miss ─────────────────────────────────
// These tests pin the chat-time "the document IS attached but Redis has no
// snapshot" recovery path. Lockstep with the smoke test
// `agent/tests/smoke/w2-vlm-cold-path.smoke.ts`.

test('intake_extractor: tier-1 hit emits spanAttrs.tier with the cached tier', async () => {
    const store = new InMemoryExtractionStore();
    await store.put({
        conversationId: 'conv-1',
        documentId: 'doc-A',
        result: {
            documentId: 'doc-A',
            docType: 'lab_pdf',
            humanReviewed: false,
            tier: 'session',
            data: { fields: [] },
        },
    });
    const tool = buildIntakeExtractor({
        extractionStore: store,
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-A', name: 'a.pdf', docType: 'lab_pdf' }],
    });
    const out = await tool.execute({ document_id: 'doc-A' }, stubCtx);
    assert.equal(out.status, 'ok');
    assert.equal((out.spanAttrs ?? {})['tier'], 'session');
    assert.equal((out.spanAttrs ?? {})['cold_path'], false);
});

test('intake_extractor: Redis miss + cold-path deps wired → runs VLM, writes back, tier=vlm', async () => {
    const store = new InMemoryExtractionStore();
    let resolveCalls = 0;
    let extractCalls = 0;
    const tool = buildIntakeExtractor({
        extractionStore: store,
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-COLD', name: 'lipid.pdf', docType: 'lab_pdf' }],
        documentBytesResolver: {
            async resolve({ documentId, token }) {
                resolveCalls += 1;
                assert.equal(documentId, 'doc-COLD');
                assert.equal(token, 'sys-tok-123');
                return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), mimeType: 'application/pdf' };
            },
        },
        coldPathExtractor: {
            async extract(input) {
                extractCalls += 1;
                assert.equal(input.documentId, 'doc-COLD');
                assert.equal(input.docType, 'lab_pdf');
                assert.equal(input.mimeType, 'application/pdf');
                return {
                    data: { fields: [{ test_name: 'LDL', value: 142 }] },
                    validationErrors: [],
                    tokensIn: 5000,
                    tokensOut: 250,
                };
            },
        },
        tokens: {
            getSystemToken: async () => ({ access_token: 'sys-tok-123', expires_at: Date.now() + 60_000, token_type: 'Bearer' }),
        } as never,
    });

    const out = await tool.execute({ document_id: 'doc-COLD' }, stubCtx);
    assert.equal(out.status, 'ok');
    assert.equal(resolveCalls, 1);
    assert.equal(extractCalls, 1);

    const attrs = out.spanAttrs ?? {};
    assert.equal(attrs['tier'], 'vlm');
    assert.equal(attrs['cold_path'], true);
    assert.equal(attrs['cold_path_outcome'], 'ok');
    assert.equal(attrs['inputTokens'], 5000);
    assert.equal(attrs['outputTokens'], 250);
    assert.equal(attrs['validationErrorCount'], 0);

    // Write-back: the next read for the same (cid, did) should hit Redis.
    const back = await store.get({ conversationId: 'conv-1', documentId: 'doc-COLD' });
    assert.ok(back, 'cold-path result must be cached back to Redis');
    assert.equal(back!.tier, 'vlm');
    assert.deepEqual(back!.data, { fields: [{ test_name: 'LDL', value: 142 }] });
});

test('intake_extractor: Redis miss + no cold-path deps → not_found preserved (legacy behavior)', async () => {
    // Deployments / tests that omit documentBytesResolver/coldPathExtractor
    // must keep getting the legacy "not_found" answer. Adding the deps
    // is opt-in.
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-X', name: 'x.pdf', docType: 'lab_pdf' }],
    });
    const out = await tool.execute({ document_id: 'doc-X' }, stubCtx);
    assert.equal(out.status, 'not_found');
    const attrs = out.spanAttrs ?? {};
    assert.equal(attrs['tier'], 'miss');
    assert.equal(attrs['cold_path_reason'], 'cold_path_deps_missing');
});

test('intake_extractor: cold path skipped when attached doc has no docType', async () => {
    let extractCalls = 0;
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-NOTYPE', name: 'mystery.pdf' }],
        documentBytesResolver: {
            async resolve() {
                throw new Error('should not be called');
            },
        },
        coldPathExtractor: {
            async extract() {
                extractCalls += 1;
                throw new Error('should not be called');
            },
        },
        tokens: {
            getSystemToken: async () => ({ access_token: 't', expires_at: Date.now() + 60_000, token_type: 'Bearer' }),
        } as never,
    });
    const out = await tool.execute({ document_id: 'doc-NOTYPE' }, stubCtx);
    assert.equal(out.status, 'not_found');
    assert.equal(extractCalls, 0);
    assert.equal((out.spanAttrs ?? {})['cold_path_reason'], 'no_doc_type');
});

test('intake_extractor: tier-2 DB hit → tier=db, writes back to Redis, no VLM call', async () => {
    // Tier 2 (Q7): when Redis is empty but the OpenEMR pending_extraction
    // table has an accepted_db row, intake_extractor returns it without
    // touching the VLM cold path. The result is also cached back into
    // Redis so the next chat turn hits tier 1.
    const store = new InMemoryExtractionStore();
    let coldExtractCalls = 0;
    let dbGetCalls = 0;
    const tool = buildIntakeExtractor({
        extractionStore: store,
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-DBHIT', name: 'cmp.pdf', docType: 'lab_pdf' }],
        extractionDbStore: {
            async get({ documentId }) {
                dbGetCalls += 1;
                assert.equal(documentId, 'doc-DBHIT');
                return {
                    documentId: 'doc-DBHIT',
                    docType: 'lab_pdf',
                    humanReviewed: true,
                    tier: 'db',
                    data: { fields: [{ test_name: 'Glucose', value: 110 }] },
                };
            },
        },
        documentBytesResolver: {
            async resolve() { throw new Error('cold path must NOT fire on tier-2 hit'); },
        },
        coldPathExtractor: {
            async extract() {
                coldExtractCalls += 1;
                throw new Error('cold path must NOT fire on tier-2 hit');
            },
        },
        tokens: {
            getSystemToken: async () => ({ access_token: 't', expires_at: Date.now() + 60_000, token_type: 'Bearer' }),
        } as never,
    });

    const out = await tool.execute({ document_id: 'doc-DBHIT' }, stubCtx);
    assert.equal(out.status, 'ok');
    assert.equal(dbGetCalls, 1);
    assert.equal(coldExtractCalls, 0, 'tier-2 hit must short-circuit the VLM cold path');

    const data = out.data as Record<string, unknown>;
    assert.equal(data['tier'], 'db');
    assert.equal((out.spanAttrs ?? {})['tier'], 'db');
    assert.equal((out.spanAttrs ?? {})['cold_path'], false);

    // Write-back: subsequent reads hit tier 1.
    const cached = await store.get({ conversationId: 'conv-1', documentId: 'doc-DBHIT' });
    assert.ok(cached, 'tier-2 result must be cached back to Redis for tier-1 hits next turn');
    assert.equal(cached!.tier, 'db');
});

test('intake_extractor: tier-2 miss → falls through to tier-3 cold path', async () => {
    // When the DB store returns null (denied/pending row, or no row),
    // the chain proceeds to the VLM cold path so chat answers stay
    // available even when no accepted_db row exists for the document.
    const store = new InMemoryExtractionStore();
    let dbGetCalls = 0;
    let coldExtractCalls = 0;
    const tool = buildIntakeExtractor({
        extractionStore: store,
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-COLD', name: 'denied.pdf', docType: 'lab_pdf' }],
        extractionDbStore: {
            async get() {
                dbGetCalls += 1;
                return null; // deny / pending / not-in-db
            },
        },
        documentBytesResolver: {
            async resolve() {
                return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), mimeType: 'application/pdf' };
            },
        },
        coldPathExtractor: {
            async extract() {
                coldExtractCalls += 1;
                return {
                    data: { fields: [{ test_name: 'LDL', value: 142 }] },
                    validationErrors: [],
                    tokensIn: 100,
                    tokensOut: 50,
                };
            },
        },
        tokens: {
            getSystemToken: async () => ({ access_token: 't', expires_at: Date.now() + 60_000, token_type: 'Bearer' }),
        } as never,
    });

    const out = await tool.execute({ document_id: 'doc-COLD' }, stubCtx);
    assert.equal(out.status, 'ok');
    assert.equal(dbGetCalls, 1, 'tier-2 must be attempted before tier-3');
    assert.equal(coldExtractCalls, 1, 'tier-2 miss must fall through to tier-3');
    assert.equal((out.spanAttrs ?? {})['tier'], 'vlm');
    assert.equal((out.spanAttrs ?? {})['cold_path'], true);
});

test('intake_extractor: cold-path extractor failure → not_found with diagnostic spanAttrs', async () => {
    const tool = buildIntakeExtractor({
        extractionStore: new InMemoryExtractionStore(),
        conversationId: 'conv-1',
        attachedDocs: [{ documentId: 'doc-FAIL', name: 'corrupt.pdf', docType: 'lab_pdf' }],
        documentBytesResolver: {
            async resolve() {
                return { bytes: new Uint8Array([0x00]), mimeType: 'application/octet-stream' };
            },
        },
        coldPathExtractor: {
            async extract() {
                return {
                    data: null,
                    validationErrors: ['Unsupported content type "octet-stream".'],
                    tokensIn: 0,
                    tokensOut: 0,
                    error: 'unsupported_content_type',
                };
            },
        },
        tokens: {
            getSystemToken: async () => ({ access_token: 't', expires_at: Date.now() + 60_000, token_type: 'Bearer' }),
        } as never,
    });
    const out = await tool.execute({ document_id: 'doc-FAIL' }, stubCtx);
    assert.equal(out.status, 'not_found');
    assert.match(out.error ?? '', /Cold-path extraction failed/);
    const attrs = out.spanAttrs ?? {};
    assert.equal(attrs['tier'], 'vlm');
    assert.equal(attrs['cold_path'], true);
    assert.equal(attrs['cold_path_outcome'], 'extract_failed');
    assert.equal(attrs['extract_error'], 'unsupported_content_type');
});
