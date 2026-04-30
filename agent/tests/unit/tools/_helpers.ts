/**
 * Test helpers for the S5 tool unit tests. Builds a ToolContext for a
 * named fixture patient (Elena by default — she has the richest dataset).
 *
 * @package   AgentForge
 */

import {
    MockFhirClient,
    MockKnowledgeAssets,
    MockPatientContextLoader,
} from '../../../src/fixtures/mocks/index.ts';
import type { PatientBundle } from '../../../src/types/bundle.ts';
import {
    patientId,
    siteId,
    userId,
    type PatientId,
    type SiteId,
    type UserId,
} from '../../../src/types/ids.ts';
import type { ToolContext } from '../../../src/types/tools.ts';

export interface BuiltContext {
    ctx: ToolContext;
    fhir: MockFhirClient;
    knowledge: MockKnowledgeAssets;
    bundle: PatientBundle;
}

export async function buildContextFor(
    id: 'patient-elena-rivera' | 'patient-marcus-chen' | 'patient-aisha-okafor' | 'patient-david-park' | 'patient-test-empty' = 'patient-elena-rivera',
): Promise<BuiltContext> {
    const fhir = new MockFhirClient();
    const loader = new MockPatientContextLoader(fhir);
    const site: SiteId = siteId('default');
    const uid: UserId = userId('user-test');
    const pid: PatientId = patientId(id);
    const bundle = await loader.load({
        site,
        userId: uid,
        userToken: 'tok-test',
        patientId: pid,
    });
    // The loader call goes through the MockFhirClient — clear it so each
    // tool's call counter starts from zero.
    fhir.reset();
    const knowledge = new MockKnowledgeAssets();
    const ctx: ToolContext = {
        patientId: pid,
        userId: uid,
        siteId: site,
        bundle,
        authToken: 'tok-test',
        fhir,
        knowledge,
    };
    return { ctx, fhir, knowledge, bundle };
}
