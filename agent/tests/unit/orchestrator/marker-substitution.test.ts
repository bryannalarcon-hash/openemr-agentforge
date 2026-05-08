/**
 * Q5 Part B — replaceClaimMarkersWithLabels.
 *
 * Substitutes every [claim:N] marker in a draft answer string with a
 * short, readable label of the matching citation. Pure function; no I/O,
 * no tracer span, no side effects. Position N (1-based) maps to a
 * traversal-order citation in the supervisor's post-citation_finder
 * answer; orphan markers (no matching citation) are stripped silently.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { replaceClaimMarkersWithLabels } from '../../../src/orchestrator/marker-substitution.ts';
import type { Citation } from '../../../src/types/citations.ts';

const adaCitation: Citation = {
    resourceType: 'Guideline',
    resourceId: 'ada-2026',
    claim: 'A1c goal',
    source_type: 'guideline',
    field_or_chunk_id: 'ada-2026:a1c-goals:0',
    quote_or_value: 'below 7 percent',
};

const accAhaCitation: Citation = {
    resourceType: 'Guideline',
    resourceId: 'acc-aha-htn-2017',
    claim: 'BP target',
    source_type: 'guideline',
};

const stubCitation: Citation = {
    resourceType: 'Guideline',
    resourceId: 'unsourced',
    claim: 'unverified',
    source_type: 'guideline',
    verified: false,
    label: '<no supporting source found>',
};

test('replaceClaimMarkersWithLabels: real ADA citation → " *(ADA 2026)*"', () => {
    const out = replaceClaimMarkersWithLabels(
        'A1c goal is below 7% [claim:1].',
        [adaCitation],
    );
    assert.equal(out, 'A1c goal is below 7% *(ADA 2026)*.');
});

test('replaceClaimMarkersWithLabels: stub citation → " *(no source found)*"', () => {
    const out = replaceClaimMarkersWithLabels(
        'Some unsourced claim [claim:1].',
        [stubCitation],
    );
    assert.equal(out, 'Some unsourced claim *(no source found)*.');
});

test('replaceClaimMarkersWithLabels: orphan marker (no citation at index N) → stripped silently', () => {
    const out = replaceClaimMarkersWithLabels(
        'Foo [claim:1] bar.',
        [], // no citations at all
    );
    assert.equal(out, 'Foo bar.');
});

test('replaceClaimMarkersWithLabels: multiple markers in one sentence each get their own label', () => {
    const out = replaceClaimMarkersWithLabels(
        'A1c goal [claim:1] and BP target [claim:2] both apply.',
        [adaCitation, accAhaCitation],
    );
    assert.equal(out, 'A1c goal *(ADA 2026)* and BP target *(ACC/AHA 2017)* both apply.');
});

test('replaceClaimMarkersWithLabels: covers all 9 corpus guideline_ids', () => {
    const expected: Array<[string, string]> = [
        ['ada-2026', 'ADA 2026'],
        ['acc-aha-htn-2017', 'ACC/AHA 2017'],
        ['cdc-adult-immz-2026', 'CDC ACIP 2026'],
        ['nhlbi-atp3', 'NHLBI ATP III'],
        ['uspstf-htn-2021', 'USPSTF BP 2021'],
        ['uspstf-bc-2024', 'USPSTF Breast 2024'],
        ['uspstf-crc-2021', 'USPSTF CRC 2021'],
        ['uspstf-dm2-2021', 'USPSTF Diabetes 2021'],
        ['uspstf-statin-2022', 'USPSTF Statin 2022'],
    ];
    for (const [guidelineId, label] of expected) {
        const cite: Citation = {
            resourceType: 'Guideline',
            resourceId: guidelineId,
            claim: 'x',
            source_type: 'guideline',
        };
        const out = replaceClaimMarkersWithLabels('Claim [claim:1].', [cite]);
        assert.equal(out, `Claim *(${label})*.`,
            `mapping for "${guidelineId}" must produce "${label}"`);
    }
});

test('replaceClaimMarkersWithLabels: unknown guideline_id falls back to raw resourceId', () => {
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'who-fictional-2099',
        claim: 'x',
        source_type: 'guideline',
    };
    const out = replaceClaimMarkersWithLabels('Claim [claim:1].', [cite]);
    assert.equal(out, 'Claim *(who-fictional-2099)*.');
});

test('replaceClaimMarkersWithLabels: source_type=document prefers source_doc_name', () => {
    const cite: Citation = {
        resourceType: 'DocumentReference',
        resourceId: 'doc-3029',
        claim: 'x',
        source_type: 'document',
        source_doc_name: 'a1c-lab-result.pdf',
    };
    const out = replaceClaimMarkersWithLabels('Lab result [claim:1].', [cite]);
    assert.equal(out, 'Lab result *(a1c-lab-result.pdf)*.');
});

test('replaceClaimMarkersWithLabels: source_type=document falls back to resourceId when no name', () => {
    const cite: Citation = {
        resourceType: 'DocumentReference',
        resourceId: 'doc-3029',
        claim: 'x',
        source_type: 'document',
    };
    const out = replaceClaimMarkersWithLabels('Lab result [claim:1].', [cite]);
    assert.equal(out, 'Lab result *(doc-3029)*.');
});

test('replaceClaimMarkersWithLabels: source_type=fhir → "ResourceType/id"', () => {
    const cite: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-elena-metformin',
        claim: 'patient is on metformin',
        source_type: 'fhir',
    };
    const out = replaceClaimMarkersWithLabels('On metformin [claim:1].', [cite]);
    assert.equal(out, 'On metformin *(MedicationRequest/med-elena-metformin)*.');
});

test('replaceClaimMarkersWithLabels: absent source_type defaults to fhir labelling', () => {
    const cite: Citation = {
        resourceType: 'Patient',
        resourceId: 'patient-elena',
        claim: 'demographics',
    };
    const out = replaceClaimMarkersWithLabels('Patient line [claim:1].', [cite]);
    assert.equal(out, 'Patient line *(Patient/patient-elena)*.');
});

test('replaceClaimMarkersWithLabels: pre-existing FHIR cites are skipped over by index, stub at slot 2 still labels claim 1', () => {
    // The supervisor wires this AFTER citation_finder runs, so the
    // citations[] array layout is: [<draft FHIR cites>, <one entry per
    // marker>]. The substitution has to skip past the draft cites to
    // find the marker-positioned ones. This test pins the offset.
    const draftFhir: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-X',
        claim: 'pre-existing draft cite',
        source_type: 'fhir',
    };
    const out = replaceClaimMarkersWithLabels(
        'A1c goal [claim:1].',
        [draftFhir, adaCitation], // draft cite first, then marker-positioned ada
    );
    // The marker index 1 should still resolve to the first MARKER-positioned
    // citation, which is ada-2026 — even though it's at array index 1.
    assert.equal(out, 'A1c goal *(ADA 2026)*.');
});
