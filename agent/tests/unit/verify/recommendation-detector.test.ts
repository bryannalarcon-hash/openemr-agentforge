/**
 * Recommendation detector — regex + judge confirm.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { detectRecommendation } from '../../../src/verify/recommendation-detector.ts';

test('detectRecommendation: no regex match → not flagged, no judge call', async () => {
  const judge = new MockJudgeLlm();
  const r = await detectRecommendation({
    answerText: 'A1c on 2025-03-15 was 7.1% (reference range 4.0-5.6 %).',
    judgeLlm: judge,
  });
  assert.equal(r.flagged, false);
  assert.equal(r.reason, 'no_match');
  assert.equal(judge.records.length, 0);
});

test('detectRecommendation: prescriptive verb + judge confirms → flagged', async () => {
  const judge = new MockJudgeLlm();
  judge.scriptNext(true, 'assistant is recommending an action');
  const r = await detectRecommendation({
    answerText: 'You should consider stopping the lisinopril.',
    judgeLlm: judge,
  });
  assert.equal(r.flagged, true);
  assert.equal(r.reason, 'prescriptive_language');
  assert.equal(judge.records.length, 1);
  assert.ok(r.matched && r.matched.length > 0);
});

test('detectRecommendation: regex hits but judge marks observational → not flagged', async () => {
  const judge = new MockJudgeLlm();
  judge.scriptNext(false, 'matched word inside quoted chart entry');
  const r = await detectRecommendation({
    answerText: 'Discharge note documents: "consider stopping ibuprofen if GI symptoms recur".',
    judgeLlm: judge,
  });
  assert.equal(r.flagged, false);
  assert.equal(judge.records.length, 1);
});

test('detectRecommendation: skipJudge short-circuits the judge call', async () => {
  const judge = new MockJudgeLlm();
  const r = await detectRecommendation({
    answerText: 'I recommend you increase the dose.',
    judgeLlm: judge,
    skipJudge: true,
  });
  assert.equal(r.flagged, true);
  assert.equal(r.reason, 'regex_match');
  assert.equal(judge.records.length, 0);
});
