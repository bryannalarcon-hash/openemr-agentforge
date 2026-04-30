/**
 * Self-test 7: JUnit output validation. Parses the XML back and verifies
 * key attributes. We use Node's built-in WHATWG-style validation by
 * sanity-checking the tag structure with a small custom parser; full XML
 * validation isn't worth a dependency here.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { reportToJUnit } from '../../../src/eval/reporter.ts';
import type { EvalReport } from '../../../src/eval/runner.ts';

const SAMPLE: EvalReport = {
  suite: 'demo & friends',
  total: 2,
  passed: 1,
  failed: 1,
  totalDurationMs: 1234,
  totalCostUsd: 0.0001,
  totalTokensUsed: 100,
  startedAt: '2026-01-01T00:00:00.000Z',
  finishedAt: '2026-01-01T00:00:01.234Z',
  perCase: [
    {
      id: 'happy',
      description: 'works',
      judgeKind: 'string-equal',
      pass: true,
      durationMs: 100,
      tokensUsed: 0,
      costUsd: 0,
    },
    {
      id: 'broken',
      description: 'fails',
      judgeKind: 'string-equal',
      pass: false,
      durationMs: 200,
      tokensUsed: 0,
      costUsd: 0,
      reasoning: 'expected "x", got "y" <bad>',
    },
  ],
};

test('JUnit XML has well-formed root and attributes', () => {
  const xml = reportToJUnit(SAMPLE);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<testsuites name="demo &amp; friends" tests="2" failures="1"/);
  assert.match(xml, /<testsuite name="demo &amp; friends" tests="2" failures="1"/);
  assert.match(xml, /<testcase classname="demo &amp; friends" name="happy" time="0\.100"\/>/);
  assert.match(xml, /<testcase classname="demo &amp; friends" name="broken" time="0\.200">/);
  assert.match(xml, /<failure message="expected &quot;x&quot;, got &quot;y&quot; &lt;bad&gt;" type="EvalFailure">/);
  assert.match(xml, /<\/testsuite>\s*<\/testsuites>$/);
});

test('JUnit XML has equal counts for opening tags and matching closers', () => {
  const xml = reportToJUnit(SAMPLE);
  const openSuites = (xml.match(/<testsuite\s/g) ?? []).length;
  const closeSuites = (xml.match(/<\/testsuite>/g) ?? []).length;
  assert.equal(openSuites, closeSuites);
  const openCases = (xml.match(/<testcase\s/g) ?? []).length;
  const closedSelf = (xml.match(/<testcase[^>]*\/>/g) ?? []).length;
  const closedFull = (xml.match(/<\/testcase>/g) ?? []).length;
  assert.equal(openCases, closedSelf + closedFull);
});
