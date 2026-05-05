/**
 * Unit tests for rebuildMessagesFromHistory's consecutive-same-role
 * collapse. The bug it fixes manifested as a blank assistant bubble on
 * follow-up turns: the orchestrator's state.messages picked up two
 * `user` entries in a row (a tool_result-bearing user turn, then a
 * fresh user question on top), and Anthropic's Messages API returned
 * an empty / 400 response that the orchestrator caught and converted
 * into a content-free `stop` event — visible to the user as an empty
 * bubble underneath their question.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { rebuildMessagesFromHistoryForTest } from '../../../src/orchestrator/loop-runner.ts';
import type { ChatMessage } from '../../../src/types/conversation.ts';

const ts = '2026-05-05T20:00:00.000Z';

test('rebuildMessagesFromHistory: alternating roles pass through unchanged', () => {
    const history: ChatMessage[] = [
        { role: 'user', content: 'Q1', timestamp: ts },
        { role: 'assistant', content: 'A1', timestamp: ts },
        { role: 'user', content: 'Q2', timestamp: ts },
    ];
    const out = rebuildMessagesFromHistoryForTest(history);
    assert.equal(out.length, 3);
    assert.equal(out[0]?.role, 'user');
    assert.equal(out[0]?.content, 'Q1');
    assert.equal(out[1]?.role, 'assistant');
    assert.equal(out[2]?.content, 'Q2');
});

test('rebuildMessagesFromHistory: consecutive user strings concatenate with two newlines', () => {
    const history: ChatMessage[] = [
        { role: 'user', content: 'tool_result_payload', timestamp: ts },
        { role: 'user', content: 'follow-up question', timestamp: ts },
    ];
    const out = rebuildMessagesFromHistoryForTest(history);
    assert.equal(out.length, 1);
    assert.equal(out[0]?.role, 'user');
    assert.equal(out[0]?.content, 'tool_result_payload\n\nfollow-up question');
});

test('rebuildMessagesFromHistory: consecutive user with content-blocks + string merges as array', () => {
    const history: ChatMessage[] = [
        {
            role: 'user',
            content: [
                { type: 'tool_result', tool_use_id: 'tu1', content: '{"ok":true}', is_error: false },
            ],
            timestamp: ts,
        },
        { role: 'user', content: 'next question', timestamp: ts },
    ];
    const out = rebuildMessagesFromHistoryForTest(history);
    assert.equal(out.length, 1);
    assert.equal(out[0]?.role, 'user');
    const merged = out[0]?.content as Array<{ type: string }>;
    assert.ok(Array.isArray(merged));
    assert.equal(merged.length, 2);
    assert.equal(merged[0]?.type, 'tool_result');
    assert.equal(merged[1]?.type, 'text');
});

test('rebuildMessagesFromHistory: 3-turn flow with tool_result + new user question survives intact', () => {
    // Reproduces the on-the-wire shape that broke before the fix:
    //  1. user (Q1)
    //  2. assistant (text + tool_use:submit_final_answer)
    //  3. user (tool_result for #2)
    //  4. user (Q2)  <-- consecutive with #3 → must merge
    const history: ChatMessage[] = [
        { role: 'user', content: 'Q1', timestamp: ts },
        {
            role: 'assistant',
            content: [
                { type: 'text', text: 'thinking…' },
                { type: 'tool_use', id: 'sfa-1', name: 'submit_final_answer', input: {} },
            ],
            timestamp: ts,
        },
        {
            role: 'user',
            content: [
                { type: 'tool_result', tool_use_id: 'sfa-1', content: 'verified', is_error: false },
            ],
            timestamp: ts,
        },
        { role: 'user', content: 'Q2', timestamp: ts },
    ];
    const out = rebuildMessagesFromHistoryForTest(history);
    // Expect 3 entries — the trailing two users collapse.
    assert.equal(out.length, 3);
    assert.equal(out[0]?.role, 'user');
    assert.equal(out[1]?.role, 'assistant');
    assert.equal(out[2]?.role, 'user');
    const tail = out[2]?.content as Array<{ type: string; text?: string }>;
    assert.ok(Array.isArray(tail));
    // First block carries the prior tool_result, second carries Q2.
    assert.equal(tail[0]?.type, 'tool_result');
    assert.equal(tail[1]?.type, 'text');
    assert.equal(tail[1]?.text, 'Q2');
});

test('rebuildMessagesFromHistory: empty history yields empty array', () => {
    assert.deepStrictEqual(rebuildMessagesFromHistoryForTest([]), []);
});
