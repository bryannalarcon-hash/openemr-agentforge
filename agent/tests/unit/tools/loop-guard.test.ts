/**
 * LoopGuard unit tests — covers each stop condition from
 * ARCHITECTURE.md §4.11, plus canonicalJSON key-order stability.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    LoopGuard,
    MAX_TOOL_ERRORS,
    MAX_TOOL_ROUNDS,
    canonicalJSON,
    hashCall,
} from '../../../src/tools/loop-guard.ts';

test('LoopGuard: returns null on first novel call', () => {
    const g = new LoopGuard();
    assert.equal(g.observe('get_active_problems', {}, false), null);
});

test('LoopGuard: iteration_cap fires once rounds exceed MAX_TOOL_ROUNDS', () => {
    const g = new LoopGuard();
    for (let i = 0; i < MAX_TOOL_ROUNDS; i += 1) {
        // Use distinct args so we don't trip the repetition guard first.
        const r = g.observe('get_active_problems', { i }, false);
        assert.equal(r, null);
    }
    const last = g.observe('get_active_problems', { i: 'overflow' }, false);
    assert.deepEqual(last, { kind: 'iteration_cap' });
});

test('LoopGuard: tool_error_budget fires once errored count exceeds MAX_TOOL_ERRORS', () => {
    const g = new LoopGuard();
    for (let i = 0; i < MAX_TOOL_ERRORS; i += 1) {
        const r = g.observe('get_active_problems', { i }, true);
        assert.equal(r, null);
    }
    const last = g.observe('get_active_problems', { i: 'overflow' }, true);
    assert.deepEqual(last, { kind: 'tool_error_budget' });
});

test('LoopGuard: repetition_soft on 2nd identical call', () => {
    const g = new LoopGuard();
    assert.equal(g.observe('get_allergies', {}, false), null);
    const r = g.observe('get_allergies', {}, false);
    assert.ok(r);
    assert.equal(r!.kind, 'repetition_soft');
    assert.equal(typeof r!.hash, 'string');
});

test('LoopGuard: repetition_hard on 3rd identical call', () => {
    const g = new LoopGuard();
    g.observe('get_allergies', {}, false);
    g.observe('get_allergies', {}, false);
    const r = g.observe('get_allergies', {}, false);
    assert.ok(r);
    assert.equal(r!.kind, 'repetition_hard');
});

test('LoopGuard: cycle detected on A,B,A,B pattern with same args', () => {
    const g = new LoopGuard();
    assert.equal(g.observe('get_active_problems', {}, false), null);
    assert.equal(g.observe('get_recent_labs', { since: '2024-01-01' }, false), null);
    // Third call repeats A — soft repetition would normally fire, but cycle
    // detection takes priority once the AB-AB pattern is visible on call #4.
    const third = g.observe('get_active_problems', {}, false);
    // After call 3 we have [A,B,A] in the recent window — not a cycle yet,
    // but seen(A) === 2 so we expect the soft-repetition signal.
    assert.equal(third?.kind, 'repetition_soft');
    const fourth = g.observe('get_recent_labs', { since: '2024-01-01' }, false);
    assert.ok(fourth);
    assert.equal(fourth!.kind, 'cycle');
});

test('LoopGuard: errored call still increments rounds', () => {
    const g = new LoopGuard();
    for (let i = 0; i < MAX_TOOL_ROUNDS; i += 1) {
        g.observe('t', { i }, false);
    }
    // 7th call — even if it errored, the iteration_cap takes priority.
    const r = g.observe('t', { i: 99 }, true);
    assert.deepEqual(r, { kind: 'iteration_cap' });
});

test('LoopGuard: argument order does not affect repetition detection', () => {
    const g = new LoopGuard();
    assert.equal(g.observe('get_lab_trend', { labName: 'A1C', count: 5 }, false), null);
    const r = g.observe('get_lab_trend', { count: 5, labName: 'A1C' }, false);
    assert.ok(r);
    assert.equal(r!.kind, 'repetition_soft');
});

test('LoopGuard: nested-object arg key order also normalized', () => {
    const g = new LoopGuard();
    g.observe('t', { a: { x: 1, y: 2 }, b: 3 }, false);
    const r = g.observe('t', { b: 3, a: { y: 2, x: 1 } }, false);
    assert.equal(r!.kind, 'repetition_soft');
});

test('canonicalJSON: stable sort across nested objects and arrays', () => {
    const a = canonicalJSON({ b: 2, a: 1, c: { y: [3, 1, 2], x: 'k' } });
    const b = canonicalJSON({ c: { x: 'k', y: [3, 1, 2] }, a: 1, b: 2 });
    assert.equal(a, b);
});

test('hashCall: distinct tool names produce distinct hashes', () => {
    assert.notEqual(hashCall('a', {}), hashCall('b', {}));
});
