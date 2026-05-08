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
