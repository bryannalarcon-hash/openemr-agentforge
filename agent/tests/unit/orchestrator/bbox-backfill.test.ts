/**
 * Q9 — Unit tests for the supervisor's document-citation bbox backfill.
 *
 * Pins the contract: when a document-source citation arrives without
 * bbox, the supervisor reads the cached extraction from the session
 * store and copies the matching field's bbox onto the Citation in
 * place. No-op for FHIR/guideline citations, citations with bbox
 * already, or cache misses.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { backfillDocumentBboxFromStore } from '../../../src/orchestrator/supervisor.ts';
import type {
    ExtractionResult,
    ExtractionSessionStore,
} from '../../../src/extraction/types.ts';
import type { Citation } from '../../../src/types/citations.ts';

class InMemoryExtractionStore implements ExtractionSessionStore {
    private readonly store = new Map<string, ExtractionResult>();
    put({ conversationId, documentId, result }: { conversationId: string; documentId: string; result: ExtractionResult }): Promise<void> {
        this.store.set(`${conversationId}:${documentId}`, result);
        return Promise.resolve();
    }
    get({ conversationId, documentId }: { conversationId: string; documentId: string }): Promise<ExtractionResult | null> {
        return Promise.resolve(this.store.get(`${conversationId}:${documentId}`) ?? null);
    }
    clearConversation(): Promise<void> { return Promise.resolve(); }
}

const labExtractionFor = (docId: string): unknown => ({
    schema_version: 'lab_pdf.v1',
    fields: [
        {
            test_name: 'Hemoglobin',
            value: 11.2,
            citation: {
                source_type: 'document',
                source_id: docId,
                page_or_section: 'p.1',
                field_or_chunk_id: 'cbc_row_1',
                quote_or_value: 'Hemoglobin 11.2 g/dL',
                bbox: [60, 220, 540, 252],
            },
        },
        {
            test_name: 'Platelets',
            value: 220,
            citation: {
                source_type: 'document',
                source_id: docId,
                page_or_section: 'p.1',
                field_or_chunk_id: 'cbc_row_3',
                quote_or_value: 'Platelets 220',
                bbox: [60, 360, 540, 392],
            },
        },
    ],
});

test('bbox backfill: missing bbox on document citation → filled from cached extraction', async () => {
    const store = new InMemoryExtractionStore();
    await store.put({
        conversationId: 'conv-1',
        documentId: 'doc-CBC',
        result: {
            documentId: 'doc-CBC',
            docType: 'lab_pdf',
            humanReviewed: false,
            tier: 'session',
            data: labExtractionFor('doc-CBC'),
        },
    });
    const citations: Citation[] = [
        {
            resourceType: 'DocumentReference',
            resourceId: 'doc-CBC',
            claim: 'Hemoglobin 11.2 g/dL',
            source_type: 'document',
            field_or_chunk_id: 'cbc_row_1',
            quote_or_value: 'Hemoglobin 11.2 g/dL',
        },
    ];

    await backfillDocumentBboxFromStore({ store, conversationId: 'conv-1', citations });

    assert.ok(citations[0]!.bbox, 'bbox must be populated post-backfill');
    assert.deepEqual(citations[0]!.bbox, [60, 220, 540, 252]);
});

test('bbox backfill: existing bbox is preserved (LLM-provided wins)', async () => {
    const store = new InMemoryExtractionStore();
    await store.put({
        conversationId: 'conv-1',
        documentId: 'doc-CBC',
        result: {
            documentId: 'doc-CBC',
            docType: 'lab_pdf',
            humanReviewed: false,
            tier: 'session',
            data: labExtractionFor('doc-CBC'),
        },
    });
    const citations: Citation[] = [
        {
            resourceType: 'DocumentReference',
            resourceId: 'doc-CBC',
            claim: 'Hemoglobin 11.2 g/dL',
            source_type: 'document',
            field_or_chunk_id: 'cbc_row_1',
            bbox: [1, 2, 3, 4],
        },
    ];

    await backfillDocumentBboxFromStore({ store, conversationId: 'conv-1', citations });
    assert.deepEqual(citations[0]!.bbox, [1, 2, 3, 4],
        'pre-existing bbox must NOT be overwritten by the cache lookup');
});

test('bbox backfill: FHIR citations are not touched', async () => {
    const store = new InMemoryExtractionStore();
    const citations: Citation[] = [
        {
            resourceType: 'Observation',
            resourceId: '7',
            claim: 'A1c 7.4',
            source_type: 'fhir',
        },
    ];
    await backfillDocumentBboxFromStore({ store, conversationId: 'conv-1', citations });
    assert.equal(citations[0]!.bbox, undefined,
        'FHIR citations must never gain a bbox via this path');
});

test('bbox backfill: cache miss → bbox stays absent (graceful degrade)', async () => {
    const store = new InMemoryExtractionStore();
    const citations: Citation[] = [
        {
            resourceType: 'DocumentReference',
            resourceId: 'doc-NOT-IN-CACHE',
            claim: 'Glucose 110',
            source_type: 'document',
            field_or_chunk_id: 'cmp_row_2',
        },
    ];
    await backfillDocumentBboxFromStore({ store, conversationId: 'conv-1', citations });
    assert.equal(citations[0]!.bbox, undefined,
        'cache miss must not throw, must not invent bbox');
});

test('bbox backfill: medication_list shape (medications[]) lookup', async () => {
    const store = new InMemoryExtractionStore();
    await store.put({
        conversationId: 'conv-1',
        documentId: 'doc-MED',
        result: {
            documentId: 'doc-MED',
            docType: 'medication_list',
            humanReviewed: false,
            tier: 'session',
            data: {
                schema_version: 'medication_list.v1',
                medications: [
                    {
                        name: 'Lisinopril',
                        dose: '10mg',
                        citation: {
                            source_type: 'document',
                            source_id: 'doc-MED',
                            page_or_section: 'p.1',
                            field_or_chunk_id: 'med_row_1',
                            quote_or_value: 'Lisinopril 10mg',
                            bbox: [40, 80, 380, 110],
                        },
                    },
                ],
            },
        },
    });
    const citations: Citation[] = [
        {
            resourceType: 'DocumentReference',
            resourceId: 'doc-MED',
            claim: 'Lisinopril 10mg',
            source_type: 'document',
            field_or_chunk_id: 'med_row_1',
        },
    ];
    await backfillDocumentBboxFromStore({ store, conversationId: 'conv-1', citations });
    assert.deepEqual(citations[0]!.bbox, [40, 80, 380, 110]);
});

test('bbox backfill: only ONE store.get() per unique documentId, even with multiple citations', async () => {
    let getCalls = 0;
    const store: ExtractionSessionStore = {
        async get({ conversationId, documentId }) {
            getCalls += 1;
            if (conversationId === 'conv-1' && documentId === 'doc-CBC') {
                return {
                    documentId: 'doc-CBC',
                    docType: 'lab_pdf',
                    humanReviewed: false,
                    tier: 'session',
                    data: labExtractionFor('doc-CBC'),
                };
            }
            return null;
        },
        async put() { /* noop */ },
        async clearConversation() { /* noop */ },
    };
    const citations: Citation[] = [
        { resourceType: 'DocumentReference', resourceId: 'doc-CBC', claim: 'a', source_type: 'document', field_or_chunk_id: 'cbc_row_1' },
        { resourceType: 'DocumentReference', resourceId: 'doc-CBC', claim: 'b', source_type: 'document', field_or_chunk_id: 'cbc_row_3' },
    ];
    await backfillDocumentBboxFromStore({ store, conversationId: 'conv-1', citations });
    assert.equal(getCalls, 1,
        'multiple citations against the same document must share one store.get() call');
    assert.deepEqual(citations[0]!.bbox, [60, 220, 540, 252]);
    assert.deepEqual(citations[1]!.bbox, [60, 360, 540, 392]);
});
