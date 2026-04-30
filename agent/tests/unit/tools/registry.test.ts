/**
 * ToolRegistry / buildToolRegistry tests.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockJudgeLlm, MockVerifier } from '../../../src/fixtures/mocks/index.ts';
import { InMemoryToolRegistry, buildToolRegistry } from '../../../src/tools/registry.ts';
import type { ToolHandler } from '../../../src/types/tools.ts';

const EXPECTED_TOOLS = [
    'get_patient_summary',
    'get_active_problems',
    'get_active_medications',
    'get_allergies',
    'get_recent_labs',
    'get_recent_encounters',
    'get_lab_trend',
    'get_encounter_note',
    'submit_final_answer',
] as const;

test('buildToolRegistry: registers all 9 tools', () => {
    const registry = buildToolRegistry({
        verifier: new MockVerifier(),
        judgeLlm: new MockJudgeLlm(),
    });
    assert.equal(registry.list().length, EXPECTED_TOOLS.length);
    for (const name of EXPECTED_TOOLS) {
        assert.ok(registry.has(name), `registry should have ${name}`);
        assert.ok(registry.get(name), `registry.get(${name}) should resolve`);
    }
});

test('buildToolRegistry: each tool exposes Anthropic-SDK-compatible input_schema', () => {
    const registry = buildToolRegistry({
        verifier: new MockVerifier(),
        judgeLlm: new MockJudgeLlm(),
    });
    for (const def of registry.list()) {
        assert.equal(typeof def.name, 'string');
        assert.equal(typeof def.description, 'string');
        assert.equal(typeof def.input_schema, 'object');
        // Anthropic's tool-use spec requires the top-level schema be type:'object'.
        assert.equal(def.input_schema.type, 'object');
    }
});

test('InMemoryToolRegistry: rejects duplicate registrations', () => {
    const stub: ToolHandler = {
        definition: { name: 'dup', description: 'x', input_schema: { type: 'object' } },
        execute: async () => ({ status: 'ok' }),
    };
    assert.throws(() => new InMemoryToolRegistry([stub, stub]), /Duplicate tool/);
});

test('InMemoryToolRegistry: get(unknown) returns undefined; has(unknown) is false', () => {
    const registry = buildToolRegistry({
        verifier: new MockVerifier(),
        judgeLlm: new MockJudgeLlm(),
    });
    assert.equal(registry.get('does_not_exist'), undefined);
    assert.equal(registry.has('does_not_exist'), false);
});
