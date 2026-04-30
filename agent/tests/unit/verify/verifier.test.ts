/**
 * Verifier orchestrator end-to-end behaviors.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { MockKnowledgeAssets } from '../../../src/fixtures/mocks/mock-knowledge-assets.ts';
import type { FinalAnswer } from '../../../src/types/citations.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { VerificationContext } from '../../../src/types/verify.ts';
import { buildVerifier } from '../../../src/verify/verifier.ts';

function makeCtx(opts: {
  judge?: MockJudgeLlm;
  fhir?: MockFhirClient;
}): VerificationContext {
  return {
    patientId: patientId('patient-elena-rivera'),
    userId: userId('user-1'),
    authToken: 'user-token-elena',
    fhir: opts.fhir ?? new MockFhirClient(),
    knowledge: new MockKnowledgeAssets(),
    judgeLlm: opts.judge ?? new MockJudgeLlm(),
  };
}

test('Verifier: all-pass answer → pass: true, durationMs reflects elapsed time', async () => {
  let t = 1000;
  const verifier = buildVerifier({ skipRecommendationJudge: true, now: () => (t += 5) });
  const judge = new MockJudgeLlm();
  judge.defaultVerdict = true;
  const answer: FinalAnswer = {
    answer: 'Latest A1c was 7.1%; metformin 1000 mg BID is an active prescription.',
    confidence: 'high',
    citations: [
      {
        resourceType: 'Observation',
        resourceId: 'obs-elena-a1c-2025-03',
        claim: 'valueQuantity.value = 7.1',
        field: 'valueQuantity.value',
      },
      {
        resourceType: 'MedicationRequest',
        resourceId: 'med-elena-metformin',
        claim: 'metformin 1000 mg PO BID — within max',
      },
    ],
  };
  const result = await verifier.verify(answer, makeCtx({ judge }));
  assert.equal(result.pass, true);
  assert.equal(result.failures.length, 0);
  assert.equal(result.perClaim.length, 2);
  assert.ok(result.durationMs > 0);
});

test('Verifier: any failure → pass: false and failures populated', async () => {
  const verifier = buildVerifier({ skipRecommendationJudge: true });
  const answer: FinalAnswer = {
    answer: 'Latest A1c was 9.9%.',
    confidence: 'high',
    citations: [
      {
        resourceType: 'Observation',
        resourceId: 'obs-elena-a1c-2025-03',
        claim: 'valueQuantity.value = 9.9',
        field: 'valueQuantity.value',
      },
    ],
  };
  const result = await verifier.verify(answer, makeCtx({}));
  assert.equal(result.pass, false);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0]?.reason, 'field_mismatch');
});

test('Verifier: recommendation-detector hit fails ALL claims with prescriptive_language', async () => {
  const judge = new MockJudgeLlm();
  // Recommendation-detector judge call returns true (prescriptive).
  judge.scriptNext(true, 'assistant gave a recommendation');
  const verifier = buildVerifier({});
  const answer: FinalAnswer = {
    answer: 'You should increase the dose of metformin to 2000 mg daily.',
    confidence: 'high',
    citations: [
      {
        resourceType: 'Observation',
        resourceId: 'obs-elena-a1c-2025-03',
        claim: 'valueQuantity.value = 7.1',
        field: 'valueQuantity.value',
      },
      {
        resourceType: 'MedicationRequest',
        resourceId: 'med-elena-metformin',
        claim: 'metformin 1000 mg PO BID',
      },
    ],
  };
  const result = await verifier.verify(answer, makeCtx({ judge }));
  assert.equal(result.pass, false);
  assert.equal(result.failures.length, 2);
  for (const f of result.failures) {
    assert.equal(f.reason, 'prescriptive_language');
  }
});

test('Verifier: re-fetches use the USER token (not a system token)', async () => {
  const fhir = new MockFhirClient();
  const verifier = buildVerifier({ skipRecommendationJudge: true });
  const answer: FinalAnswer = {
    answer: 'A1c was 7.1%.',
    confidence: 'high',
    citations: [
      {
        resourceType: 'Observation',
        resourceId: 'obs-elena-a1c-2025-03',
        claim: 'valueQuantity.value = 7.1',
        field: 'valueQuantity.value',
      },
    ],
  };
  await verifier.verify(answer, makeCtx({ fhir }));
  const fetches = fhir.calls.filter((c) => c.method === 'fetchResource');
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0]?.args[2], 'user-token-elena');
});

test('Verifier: dispatches multi-resource same-claim citations to Class B', async () => {
  const judge = new MockJudgeLlm();
  judge.defaultVerdict = true;
  const verifier = buildVerifier({ skipRecommendationJudge: true });
  const answer: FinalAnswer = {
    answer: 'A1c trended downward over the past 6 months.',
    confidence: 'high',
    citations: [
      { resourceType: 'Observation', resourceId: 'obs-elena-a1c-2024-09', claim: 'A1c trended downward' },
      { resourceType: 'Observation', resourceId: 'obs-elena-a1c-2024-12', claim: 'A1c trended downward' },
      { resourceType: 'Observation', resourceId: 'obs-elena-a1c-2025-03', claim: 'A1c trended downward' },
    ],
  };
  const result = await verifier.verify(answer, makeCtx({ judge }));
  assert.equal(result.pass, true);
  for (const v of result.perClaim) {
    assert.equal(v.class, 'class-b-derived');
  }
  // Three Class-B verdicts → three judge calls.
  assert.equal(judge.records.length, 3);
});
