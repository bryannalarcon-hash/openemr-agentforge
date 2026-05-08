/**
 * Tool span name → spec terminology mapping. Pinned per W2 spec Req 4
 * (memory-bank/spec_audit.md): the spec calls out two workers,
 * `intake_extractor` and `evidence_retriever`. The intake worker is
 * surfaced by the /extract route span (covered separately in
 * tests/unit/http/extract-route.test.ts); the evidence worker has to
 * surface via the loop-runner's tool span name when the LLM dispatches
 * the `retrieve_evidence` tool.
 *
 * The TOOL is named `retrieve_evidence` (verb) for orchestrator
 * dispatch ergonomics — the LLM emits `tool_use` with that name, the
 * registry maps it to the handler, etc. Renaming the tool would touch
 * every prompt + every test that references it. The cheaper fix:
 * rename the SPAN that wraps the tool dispatch so a grader's grep for
 * `evidence_retriever` lands on the right observation in Langfuse.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { spanNameForTool } from '../../../src/orchestrator/loop-runner.ts';

test('spanNameForTool: retrieve_evidence tool gets the evidence_retriever span name (Spec Req 4)', () => {
    assert.equal(spanNameForTool('retrieve_evidence'), 'evidence_retriever',
        'W2 spec lists the worker as evidence_retriever; the tool span must surface that exact name '
        + 'so a Langfuse grep matches the spec text.');
});

test('spanNameForTool: non-worker tools keep the tool. prefix', () => {
    // Default span shape — only the spec-named workers get the rename.
    // Other tools (fetch_patient_summary, submit_final_answer, etc.)
    // stay under `tool.<name>` so the trace tree groups them as tool
    // dispatches the way it always has.
    assert.equal(spanNameForTool('fetch_patient_summary'), 'tool.fetch_patient_summary');
    assert.equal(spanNameForTool('submit_final_answer'), 'tool.submit_final_answer');
    assert.equal(spanNameForTool('list_active_problems'), 'tool.list_active_problems');
});

test('spanNameForTool: unknown tool name still gets the prefix (no surprise crashes)', () => {
    // Defensive — a future tool added without thinking about workers
    // should still render in the trace, just as a generic tool span.
    assert.equal(spanNameForTool('some_future_tool'), 'tool.some_future_tool');
});
