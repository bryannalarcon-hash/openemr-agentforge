/**
 * Class-document pass-through verification.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Citation } from '../../../src/types/citations.ts';
import { verifyClassDocument } from '../../../src/verify/class-document.ts';

test('verifyClassDocument: complete citation passes', () => {
  const c: Citation = {
    resourceType: 'DocumentReference',
    resourceId: 'doc-123',
    claim: 'Hemoglobin 14.5 g/dL',
    source_type: 'document',
    page_or_section: 'p.1',
    field_or_chunk_id: 'lab_row_3',
    quote_or_value: '14.5',
  };
  const r = verifyClassDocument({ citation: c });
  assert.equal(r.pass, true);
  assert.equal(r.class, 'class-document');
  const ev = r.evidence as { kind: string; quoteOrValue: string };
  assert.equal(ev.kind, 'document_citation');
  assert.equal(ev.quoteOrValue, '14.5');
});

test('verifyClassDocument: missing quote_or_value fails', () => {
  const c: Citation = {
    resourceType: 'DocumentReference',
    resourceId: 'doc-123',
    claim: 'Hemoglobin 14.5 g/dL',
    source_type: 'document',
    page_or_section: 'p.1',
  };
  const r = verifyClassDocument({ citation: c });
  assert.equal(r.pass, false);
  assert.equal(r.reason, 'missing_quote_or_value');
});

test('verifyClassDocument: missing resource_id fails', () => {
  const c: Citation = {
    resourceType: 'DocumentReference',
    resourceId: '',
    claim: 'Hemoglobin 14.5 g/dL',
    source_type: 'document',
    quote_or_value: '14.5',
  };
  const r = verifyClassDocument({ citation: c });
  assert.equal(r.pass, false);
  assert.equal(r.reason, 'missing_resource_id');
});

test('verifyClassDocument: missing resource_type fails', () => {
  const c: Citation = {
    resourceType: '',
    resourceId: 'doc-123',
    claim: 'Hemoglobin 14.5 g/dL',
    source_type: 'document',
    quote_or_value: '14.5',
  };
  const r = verifyClassDocument({ citation: c });
  assert.equal(r.pass, false);
  assert.equal(r.reason, 'missing_resource_type');
});

test('verifyClassDocument: page_or_section is optional (not load-bearing)', () => {
  const c: Citation = {
    resourceType: 'DocumentReference',
    resourceId: 'doc-123',
    claim: 'Hemoglobin 14.5 g/dL',
    source_type: 'document',
    quote_or_value: '14.5',
  };
  const r = verifyClassDocument({ citation: c });
  assert.equal(r.pass, true);
});
