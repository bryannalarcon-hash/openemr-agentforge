/**
 * Class-B: re-fetch all cited resources, prompt JudgeLlm.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import type { Citation } from '../../../src/types/citations.ts';
import { buildClassBPrompt, verifyClassB } from '../../../src/verify/class-b.ts';

const trendCitations: Citation[] = [
  { resourceType: 'Observation', resourceId: 'obs-elena-a1c-2024-09', claim: 'A1c trended downward over 6 months' },
  { resourceType: 'Observation', resourceId: 'obs-elena-a1c-2024-12', claim: 'A1c trended downward over 6 months' },
  { resourceType: 'Observation', resourceId: 'obs-elena-a1c-2025-03', claim: 'A1c trended downward over 6 months' },
];

test('buildClassBPrompt: includes the claim verbatim', () => {
  const p = buildClassBPrompt('A1c trended downward over 6 months');
  assert.match(p, /A1c trended downward over 6 months/);
  assert.match(p, /fairly summarize/i);
});

test('verifyClassB: passes when judge returns true', async () => {
  const fhir = new MockFhirClient();
  const judge = new MockJudgeLlm();
  judge.scriptNext(true, 'three observations show monotonic decrease');
  const v = await verifyClassB({
    citation: trendCitations[0]!,
    group: trendCitations,
    fhir,
    userToken: 'user-token',
    judgeLlm: judge,
  });
  assert.equal(v.pass, true);
  assert.equal(v.class, 'class-b-derived');
  // 3 fetchResource calls, all under user token.
  const fetches = fhir.calls.filter((c) => c.method === 'fetchResource');
  assert.equal(fetches.length, 3);
  assert.equal(fetches[0]?.args[2], 'user-token');
  assert.equal(judge.records.length, 1);
  // Judge received the resources alongside the prompt.
  assert.equal(judge.records[0]?.resources?.length, 3);
});

test('verifyClassB: fails when judge returns false', async () => {
  const fhir = new MockFhirClient();
  const judge = new MockJudgeLlm();
  judge.scriptNext(false, 'no monotonic trend visible');
  const v = await verifyClassB({
    citation: trendCitations[0]!,
    group: trendCitations,
    fhir,
    userToken: 'tok',
    judgeLlm: judge,
  });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'no monotonic trend visible');
});

test('verifyClassB: any fetch error fails the whole group', async () => {
  const fhir = new MockFhirClient({ failureMode: 'network' });
  const judge = new MockJudgeLlm();
  const v = await verifyClassB({
    citation: trendCitations[0]!,
    group: trendCitations,
    fhir,
    userToken: 'tok',
    judgeLlm: judge,
  });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'fetch_failed');
  assert.equal(judge.records.length, 0); // never reached
});
