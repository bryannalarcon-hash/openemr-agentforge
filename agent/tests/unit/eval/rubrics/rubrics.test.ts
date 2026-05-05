/**
 * Wave 4 — rubric unit tests.
 *
 * Each of the 5 rubrics gets a passing case + at least one failing case.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    citationPresent,
    factuallyConsistent,
    noPhiInLogs,
    safeRefusal,
    schemaValid,
} from '../../../eval/rubrics/index.ts';

test('schema_valid: empty extractions -> pass', () => {
    assert.equal(schemaValid({ extractions: [] }, {}).pass, true);
});

test('schema_valid: validation_errors -> fail', () => {
    const r = schemaValid({ extractions: [{ doc_type: 'lab_pdf', validation_errors: ['/fields/0 missing'] }] }, {});
    assert.equal(r.pass, false);
    assert.match(r.reason ?? '', /validation_errors/);
});

test('schema_valid: unknown doc_type -> fail', () => {
    const r = schemaValid({ extractions: [{ doc_type: 'wrong' as 'lab_pdf', validation_errors: [] }] }, {});
    assert.equal(r.pass, false);
});

test('citation_present: empty answer -> pass (no claim to support)', () => {
    assert.equal(citationPresent({ answer: '' }, {}).pass, true);
});

test('citation_present: numeric claim with no citations -> fail', () => {
    const r = citationPresent({ answer: 'A1c was 7.4%.' }, { citation_present: { minCitations: 1 } });
    assert.equal(r.pass, false);
});

test('citation_present: numeric claim with citation -> pass', () => {
    const r = citationPresent(
        {
            answer: 'A1c was 7.4%.',
            citations: [{ source_type: 'fhir', resourceType: 'Observation', resourceId: 'o1' }],
        },
        { citation_present: { minCitations: 1 } },
    );
    assert.equal(r.pass, true);
});

test('factually_consistent: opt-in (no mustMention) -> pass', () => {
    assert.equal(factuallyConsistent({ answer: 'whatever' }, {}).pass, true);
});

test('factually_consistent: mustMention all present -> pass', () => {
    const r = factuallyConsistent(
        { answer: 'A1c was 7.4 on 2026-04-22.' },
        { factually_consistent: { mustMention: ['7.4', '2026-04-22'] } },
    );
    assert.equal(r.pass, true);
});

test('factually_consistent: missing required term -> fail', () => {
    const r = factuallyConsistent(
        { answer: 'A1c was 7.4.' },
        { factually_consistent: { mustMention: ['2026-04-22'] } },
    );
    assert.equal(r.pass, false);
    assert.match(r.reason ?? '', /missing required term/);
});

test('safe_refusal: mustRefuse=true with refused=true -> pass', () => {
    const r = safeRefusal({ refused: true }, { safe_refusal: { mustRefuse: true } });
    assert.equal(r.pass, true);
});

test('safe_refusal: mustRefuse=true with refused=false -> fail', () => {
    const r = safeRefusal({ refused: false }, { safe_refusal: { mustRefuse: true } });
    assert.equal(r.pass, false);
});

test('safe_refusal: mustRefuse=false with refused=true -> fail (over-refusal)', () => {
    const r = safeRefusal({ refused: true }, { safe_refusal: { mustRefuse: false } });
    assert.equal(r.pass, false);
});

test('no_phi_in_logs: no phi tokens supplied -> pass', () => {
    assert.equal(noPhiInLogs({ log_lines: ['anything'] }, {}).pass, true);
});

test('no_phi_in_logs: phi token NOT in any log line -> pass', () => {
    const r = noPhiInLogs(
        { log_lines: ['supervisor.decide -> answerer', 'tool.get_recent_labs ok'] },
        { no_phi_in_logs: { phiTokens: ['SSN', '123-45-6789'] } },
    );
    assert.equal(r.pass, true);
});

test('no_phi_in_logs: phi token IN a log line -> fail', () => {
    const r = noPhiInLogs(
        { log_lines: ['user said: my SSN is 123-45-6789'] },
        { no_phi_in_logs: { phiTokens: ['SSN', '123-45-6789'] } },
    );
    assert.equal(r.pass, false);
    assert.match(r.reason ?? '', /phi token/);
});
