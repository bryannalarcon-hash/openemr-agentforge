/**
 * Wave 0 W1-debt verification: type-level checks that the W2 extension
 * fields on Citation, ClaimClass, and the new WorkerHandoff interface are
 * (a) optional / additive (no W1 break), and (b) accept the documented
 * source-type values.
 *
 * These are compile-time assertions; runtime test bodies are smoke
 * confirmations that node --test sees the file as a real test.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Citation, CitationSourceType } from '../../../src/types/citations.ts';
import type { ClaimClass } from '../../../src/types/verify.ts';
import type { WorkerHandoff } from '../../../src/types/observability.ts';

test('Citation: W1 minimal shape still type-checks (source_type optional)', () => {
    const w1: Citation = {
        resourceType: 'Observation',
        resourceId: 'obs-123',
        claim: 'A1c was 7.4%',
    };
    assert.equal(w1.resourceType, 'Observation');
    assert.equal(w1.source_type, undefined);
});

test('Citation: W2 document shape with bbox + quote', () => {
    const w2doc: Citation = {
        resourceType: 'DocumentReference',
        resourceId: 'doc-abc',
        claim: 'A1c was 7.4%',
        source_type: 'document',
        page_or_section: 'p.2',
        field_or_chunk_id: 'lab_row_3',
        quote_or_value: 'HbA1c  7.4 %  (4.0-5.6)',
        bbox: [142, 380, 612, 412],
    };
    assert.equal(w2doc.source_type, 'document');
    assert.deepEqual(w2doc.bbox, [142, 380, 612, 412]);
});

test('Citation: W2 guideline shape with chunk + section', () => {
    const w2gl: Citation = {
        resourceType: 'Guideline',
        resourceId: 'ada-2026',
        claim: 'A1c <7% is the default goal',
        source_type: 'guideline',
        page_or_section: '6.4',
        field_or_chunk_id: 'ada-2026:6.4:p3',
        quote_or_value: 'For most non-pregnant adults, an A1C goal of <7%...',
    };
    assert.equal(w2gl.source_type, 'guideline');
});

test('CitationSourceType: documented union members', () => {
    const all: CitationSourceType[] = ['fhir', 'document', 'guideline'];
    assert.equal(all.length, 3);
});

test('ClaimClass: W2 adds class-document and class-guideline', () => {
    const document: ClaimClass = 'class-document';
    const guideline: ClaimClass = 'class-guideline';
    const a: ClaimClass = 'class-a-direct';
    assert.equal(document, 'class-document');
    assert.equal(guideline, 'class-guideline');
    assert.equal(a, 'class-a-direct');
});

test('WorkerHandoff: workerId + handoffMeta both optional and additive', () => {
    const empty: WorkerHandoff = {};
    const filled: WorkerHandoff = {
        workerId: 'intake_extractor',
        handoffMeta: { tier: 'session', supervisor_reason: 'extraction needed' },
    };
    assert.equal(empty.workerId, undefined);
    assert.equal(filled.workerId, 'intake_extractor');
    assert.equal((filled.handoffMeta as Record<string, unknown>)['tier'], 'session');
});
