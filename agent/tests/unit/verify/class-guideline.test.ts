/**
 * Class-guideline pass-through verification.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Citation } from '../../../src/types/citations.ts';
import { verifyClassGuideline } from '../../../src/verify/class-guideline.ts';

test('verifyClassGuideline: complete citation passes', () => {
  const c: Citation = {
    resourceType: 'Guideline',
    resourceId: 'uspstf-statin-2022',
    claim: 'Statin for primary prevention age 40-75',
    source_type: 'guideline',
    page_or_section: 'recommendation 1',
    field_or_chunk_id: 'uspstf-statin-2022#3',
    quote_or_value: 'recommend statin therapy for primary prevention',
  };
  const r = verifyClassGuideline({ citation: c });
  assert.equal(r.pass, true);
  assert.equal(r.class, 'class-guideline');
  const ev = r.evidence as { kind: string; chunkId: string };
  assert.equal(ev.kind, 'guideline_citation');
  assert.equal(ev.chunkId, 'uspstf-statin-2022#3');
});

test('verifyClassGuideline: missing quote_or_value fails', () => {
  const c: Citation = {
    resourceType: 'Guideline',
    resourceId: 'uspstf-statin-2022',
    claim: 'x',
    source_type: 'guideline',
  };
  const r = verifyClassGuideline({ citation: c });
  assert.equal(r.pass, false);
  assert.equal(r.reason, 'missing_quote_or_value');
});

test('verifyClassGuideline: missing resource_id fails', () => {
  const c: Citation = {
    resourceType: 'Guideline',
    resourceId: '',
    claim: 'x',
    source_type: 'guideline',
    quote_or_value: 'q',
  };
  const r = verifyClassGuideline({ citation: c });
  assert.equal(r.pass, false);
  assert.equal(r.reason, 'missing_resource_id');
});
