/**
 * Unit tests for the 9 S5 tools.
 *
 * Covers:
 *   - Each tool's happy path against fixture data.
 *   - Warm-path tools issue ZERO MockFhirClient calls.
 *   - Cold-path tools issue exactly the documented FHIR call shape.
 *   - Schema-invalid input returns {status: 'error', error: 'invalid_input'}
 *     and never throws.
 *   - submit_final_answer drives the Verifier and translates the verdict.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { execute as getActiveMedications } from '../../../src/tools/get-active-medications.ts';
import { execute as getActiveProblems } from '../../../src/tools/get-active-problems.ts';
import { execute as getAllergies } from '../../../src/tools/get-allergies.ts';
import { execute as getEncounterNote } from '../../../src/tools/get-encounter-note.ts';
import { execute as getLabTrend } from '../../../src/tools/get-lab-trend.ts';
import { execute as getPatientSummary } from '../../../src/tools/get-patient-summary.ts';
import { execute as getRecentEncounters } from '../../../src/tools/get-recent-encounters.ts';
import { execute as getRecentLabs } from '../../../src/tools/get-recent-labs.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';
import { MockJudgeLlm, MockVerifier } from '../../../src/fixtures/mocks/index.ts';
import { buildContextFor } from './_helpers.ts';

// ───────────────────────────────────────────────── happy paths ─────────

test('get_patient_summary: returns demographics + counts, zero FHIR calls', async () => {
    const { ctx, fhir } = await buildContextFor();
    const r = await getPatientSummary({}, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { patient: { id: string }; counts: Record<string, number>; bundleAge: { fetchedAt: string } };
    assert.equal(data.patient.id, ctx.patientId);
    assert.ok(typeof data.counts.problems === 'number');
    assert.ok(typeof data.bundleAge.fetchedAt === 'string');
    assert.equal(fhir.calls.length, 0);
});

test('get_active_problems: filters to active, zero FHIR calls', async () => {
    const { ctx, fhir, bundle } = await buildContextFor();
    const r = await getActiveProblems({}, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { items: Array<{ id: string }>; count: number };
    const activeFromBundle = bundle.conditions.filter((c) => c.clinicalStatus === 'active').length;
    assert.equal(data.count, activeFromBundle);
    assert.equal(fhir.calls.length, 0);
});

test('get_active_medications: filters to active, zero FHIR calls', async () => {
    const { ctx, fhir, bundle } = await buildContextFor();
    const r = await getActiveMedications({}, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { items: Array<{ id: string }>; count: number };
    const activeFromBundle = bundle.medications.filter((m) => m.status === 'active').length;
    assert.equal(data.count, activeFromBundle);
    assert.equal(fhir.calls.length, 0);
});

test('get_allergies: returns bundle allergies, zero FHIR calls', async () => {
    const { ctx, fhir, bundle } = await buildContextFor();
    const r = await getAllergies({}, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { count: number };
    assert.equal(data.count, bundle.allergies.length);
    assert.equal(fhir.calls.length, 0);
});

test('get_recent_encounters: sorted desc, capped at count, zero FHIR calls', async () => {
    const { ctx, fhir } = await buildContextFor();
    const r = await getRecentEncounters({ count: 3 }, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { items: Array<{ date: string }>; count: number };
    assert.ok(data.items.length <= 3);
    for (let i = 1; i < data.items.length; i += 1) {
        assert.ok((data.items[i - 1]?.date ?? '') >= (data.items[i]?.date ?? ''));
    }
    assert.equal(fhir.calls.length, 0);
});

test('get_recent_labs: warm path when since is inside the bundle window', async () => {
    const { ctx, fhir } = await buildContextFor();
    const r = await getRecentLabs({ since: ctx.bundle.meta.fetchedAt.slice(0, 10) }, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { source: string };
    assert.equal(data.source, 'bundle');
    assert.equal(fhir.calls.length, 0);
});

test('get_lab_trend: warm when bundle has enough samples (Elena has 3 A1Cs)', async () => {
    const { ctx, fhir } = await buildContextFor('patient-elena-rivera');
    const r = await getLabTrend({ labName: 'A1C', count: 1 }, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { source: string; loinc: { code: string } };
    assert.equal(data.loinc.code, '4548-4');
    assert.equal(data.source, 'bundle');
    assert.equal(fhir.calls.length, 0);
});

test('get_lab_trend: not_found when knowledge map has no entry for the name', async () => {
    const { ctx, fhir } = await buildContextFor();
    const r = await getLabTrend({ labName: 'nonexistent-lab' }, ctx);
    assert.equal(r.status, 'not_found');
    assert.equal(r.error, 'unknown_lab_name');
    assert.equal(fhir.calls.length, 0);
});

test('get_encounter_note: cold path issues exactly one fetchResource call', async () => {
    const { ctx, fhir } = await buildContextFor();
    // The fixtures don't carry DocumentReferences, so we monkey-patch
    // the fhir client with a predictable response.
    const noteText = 'Patient reports improved control after metformin titration.';
    const original = fhir.fetchResource.bind(fhir);
    async function patched<T>(resourceType: string, id: string, token: string): Promise<T> {
        fhir.calls.push({ method: 'fetchResource', args: [resourceType, id, token] });
        if (resourceType === 'DocumentReference' && id === 'doc-1') {
            return {
                resourceType: 'DocumentReference',
                id,
                type: { coding: [{ system: 'http://loinc.org', code: '34109-9', display: 'Note' }] },
                date: '2025-04-01T10:00:00Z',
                content: [
                    {
                        attachment: {
                            contentType: 'text/plain',
                            data: Buffer.from(noteText, 'utf8').toString('base64'),
                        },
                    },
                ],
                context: { encounter: [{ reference: 'Encounter/enc-1' }] },
            } as T;
        }
        return original<T>(resourceType, id, token);
    }
    fhir.fetchResource = patched;

    const r = await getEncounterNote({ documentReferenceId: 'doc-1' }, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { text: string; encounterRef: string };
    assert.equal(data.text, noteText);
    assert.equal(data.encounterRef, 'Encounter/enc-1');
    assert.equal(fhir.calls.length, 1);
    assert.equal(fhir.calls[0]?.method, 'fetchResource');
});

// ─────────────────────────────────────────── input-validation rejects ──

test('get_active_problems: rejects unexpected properties without throwing', async () => {
    const { ctx } = await buildContextFor();
    const r = await getActiveProblems({ unexpected: true }, ctx);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});

test('get_recent_encounters: rejects negative count without throwing', async () => {
    const { ctx } = await buildContextFor();
    const r = await getRecentEncounters({ count: -1 }, ctx);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});

test('get_lab_trend: rejects missing labName without throwing', async () => {
    const { ctx } = await buildContextFor();
    const r = await getLabTrend({}, ctx);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});

test('get_encounter_note: rejects missing documentReferenceId without throwing', async () => {
    const { ctx } = await buildContextFor();
    const r = await getEncounterNote({}, ctx);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});

test('get_recent_labs: rejects out-of-range days without throwing', async () => {
    const { ctx } = await buildContextFor();
    const r = await getRecentLabs({ days: -5 }, ctx);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});

// ──────────────────────────────────────────────── warm/cold detection ──

test('get_recent_labs: cold path when since predates the bundle window', async () => {
    const { ctx, fhir } = await buildContextFor();
    const fiveYearsAgo = new Date(ctx.bundle.meta.fetchedAt);
    fiveYearsAgo.setUTCFullYear(fiveYearsAgo.getUTCFullYear() - 5);
    const since = fiveYearsAgo.toISOString().slice(0, 10);
    const r = await getRecentLabs({ since }, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { source: string };
    assert.equal(data.source, 'fhir');
    assert.equal(fhir.calls.length, 1);
    assert.equal(fhir.calls[0]?.method, 'search');
});

test('get_lab_trend: cold path when bundle has fewer samples than requested count', async () => {
    const { ctx, fhir } = await buildContextFor('patient-elena-rivera');
    // Elena has 3 A1C observations in fixtures; ask for 25 to force cold.
    const r = await getLabTrend({ labName: 'A1C', count: 25 }, ctx);
    assert.equal(r.status, 'ok');
    const data = r.data as { source: string };
    assert.equal(data.source, 'fhir');
    assert.equal(fhir.calls.length, 1);
    assert.equal(fhir.calls[0]?.method, 'search');
    const args = fhir.calls[0]?.args as [string, Record<string, string>, string];
    assert.equal(args[0], 'Observation');
    assert.equal(args[1].code, 'http://loinc.org|4548-4');
    assert.equal(args[1]._sort, '-date');
});

// ─────────────────────────────────────── submit_final_answer flow tests

test('submit_final_answer: pass returns ok + final FinalAnswer', async () => {
    const { ctx } = await buildContextFor();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const r = await handler.execute(
        {
            answer: 'Patient is on metformin 1000 mg BID.',
            citations: [{ resource_type: 'MedicationRequest', resource_id: 'med-elena-metformin', claim: 'metformin' }],
            confidence: 'high',
        },
        ctx,
    );
    assert.equal(r.status, 'ok');
    const data = r.data as { final: { answer: string }; verification: { verifiedClaims: number } };
    assert.equal(data.final.answer, 'Patient is on metformin 1000 mg BID.');
    assert.equal(data.verification.verifiedClaims, 1);
    assert.equal(verifier.calls.length, 1);
});

test('submit_final_answer: fail returns verification_failed with failure list', async () => {
    const { ctx } = await buildContextFor();
    const verifier = new MockVerifier();
    verifier.setVerdict('MedicationRequest/med-elena-metformin', false);
    const judge = new MockJudgeLlm();
    const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const r = await handler.execute(
        {
            answer: 'Hallucinated claim.',
            citations: [{ resource_type: 'MedicationRequest', resource_id: 'med-elena-metformin', claim: 'unsupported' }],
            confidence: 'low',
        },
        ctx,
    );
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'verification_failed');
    const data = r.data as { failures: Array<{ citation: { resourceId: string } }> };
    assert.equal(data.failures.length, 1);
    assert.equal(data.failures[0]?.citation.resourceId, 'med-elena-metformin');
});

test('submit_final_answer: rejects malformed input without throwing', async () => {
    const { ctx } = await buildContextFor();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const r = await handler.execute({ answer: 'no citations' }, ctx);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
    assert.equal(verifier.calls.length, 0);
});

test('submit_final_answer: accepts W2 document citation fields and forwards them on the FinalAnswer', async () => {
    const { ctx } = await buildContextFor();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const r = await handler.execute(
        {
            answer: 'Hemoglobin is 14.5 g/dL on 2026-01-15.',
            citations: [
                {
                    resource_type: 'DocumentReference',
                    resource_id: 'doc-123',
                    claim: 'Hemoglobin 14.5 g/dL',
                    source_type: 'document',
                    page_or_section: 'p.1',
                    field_or_chunk_id: 'lab_row_3',
                    quote_or_value: '14.5',
                    bbox: [0.1, 0.2, 0.3, 0.4],
                },
            ],
            confidence: 'high',
        },
        ctx,
    );
    assert.equal(r.status, 'ok');
    const data = r.data as { final: { citations: Array<Record<string, unknown>> } };
    const c0 = data.final.citations[0]!;
    assert.equal(c0.resourceType, 'DocumentReference');
    assert.equal(c0.resourceId, 'doc-123');
    assert.equal(c0.source_type, 'document');
    assert.equal(c0.page_or_section, 'p.1');
    assert.equal(c0.field_or_chunk_id, 'lab_row_3');
    assert.equal(c0.quote_or_value, '14.5');
    assert.deepEqual(c0.bbox, [0.1, 0.2, 0.3, 0.4]);
});

test('submit_final_answer: accepts W2 guideline citation fields', async () => {
    const { ctx } = await buildContextFor();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const r = await handler.execute(
        {
            answer: 'USPSTF recommends statins for primary prevention in adults age 40-75 with risk factors.',
            citations: [
                {
                    resource_type: 'Guideline',
                    resource_id: 'uspstf-statin-2022',
                    claim: 'Statin for primary prevention',
                    source_type: 'guideline',
                    field_or_chunk_id: 'uspstf-statin-2022#3',
                    quote_or_value: 'recommend statin therapy for primary prevention',
                },
            ],
            confidence: 'medium',
        },
        ctx,
    );
    assert.equal(r.status, 'ok');
    const data = r.data as { final: { citations: Array<Record<string, unknown>> } };
    assert.equal(data.final.citations[0]!.source_type, 'guideline');
});

test('submit_final_answer: rejects unknown source_type', async () => {
    const { ctx } = await buildContextFor();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const handler = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const r = await handler.execute(
        {
            answer: 'x',
            citations: [{
                resource_type: 'X', resource_id: 'y', claim: 'z',
                source_type: 'made_up', // not in the enum
            }],
            confidence: 'low',
        },
        ctx,
    );
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});
