/**
 * Self-test 1+2+3: string-equal, shape-match, llm judge.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import {
  llmJudge,
  shapeMatchJudge,
  stringEqualJudge,
} from '../../../src/eval/judge-fns.ts';

test('stringEqualJudge passes after trim+normalize', async () => {
  const j = stringEqualJudge();
  assert.equal((await j('  hello  ', 'hello')).pass, true);
  assert.equal((await j('hello\nworld', 'hello world')).pass, true);
  const fail = await j('hi', 'hello');
  assert.equal(fail.pass, false);
  assert.match(fail.reasoning ?? '', /expected "hello"/);
});

test('shapeMatchJudge ignores extra fields in actual', async () => {
  const j = shapeMatchJudge();
  const actual = { id: 1, name: 'a', extra: 'ignore me' };
  const expected = { id: 1, name: 'a' };
  assert.equal((await j(actual, expected)).pass, true);

  const bad = await j({ id: 1 }, { id: 2 });
  assert.equal(bad.pass, false);
});

test('shapeMatchJudge handles nested arrays', async () => {
  const j = shapeMatchJudge();
  const actual = { items: [{ k: 1 }, { k: 2 }] };
  const expected = { items: [{ k: 1 }, { k: 2 }] };
  assert.equal((await j(actual, expected)).pass, true);

  const wrongLen = await j({ items: [{ k: 1 }] }, expected);
  assert.equal(wrongLen.pass, false);
  assert.match(wrongLen.reasoning ?? '', /length/);
});

test('llmJudge calls JudgeLlm and surfaces verdict', async () => {
  const mock = new MockJudgeLlm();
  mock.scriptNext(true, 'looks fine');
  const j = llmJudge(mock, (actual, expected) => ({
    prompt: `Compare ${JSON.stringify(actual)} to ${JSON.stringify(expected)}`,
  }));
  const result = await j('actual-x', 'expected-x');
  assert.equal(result.pass, true);
  assert.equal(result.reasoning, 'looks fine');
  assert.equal(result.tokensUsed, 50);
  assert.equal(mock.records.length, 1);
});
