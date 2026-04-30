/**
 * Helpers for the tools eval runner.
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

export type FixturePid =
    | 'patient-elena-rivera'
    | 'patient-marcus-chen'
    | 'patient-aisha-okafor'
    | 'patient-david-park'
    | 'patient-test-empty';

export interface BuiltContext {
    ctx: ToolContext;
    fhir: MockFhirClient;
    knowledge: MockKnowledgeAssets;
    bundle: PatientBundle;
}

export async function buildContextFor(id: FixturePid): Promise<BuiltContext> {
    const fhir = new MockFhirClient();
    const loader = new MockPatientContextLoader(fhir);
    const site: SiteId = siteId('default');
    const uid: UserId = userId('user-eval');
    const pid: PatientId = patientId(id);
    const bundle = await loader.load({
        site,
        userId: uid,
        userToken: 'tok-eval',
        patientId: pid,
    });
    fhir.reset();
    const knowledge = new MockKnowledgeAssets();
    return {
        ctx: {
            patientId: pid,
            userId: uid,
            siteId: site,
            bundle,
            authToken: 'tok-eval',
            fhir,
            knowledge,
        },
        fhir,
        knowledge,
        bundle,
    };
}

export interface DocRefSpec {
    id: string;
    text: string;
    encounterRef?: string;
}

export function makeDocumentReferenceFhir(
    fhir: MockFhirClient,
    spec: DocRefSpec,
): MockFhirClient['fetchResource'] {
    const original = fhir.fetchResource.bind(fhir);
    return async function patched<T>(resourceType: string, id: string, token: string): Promise<T> {
        fhir.calls.push({ method: 'fetchResource', args: [resourceType, id, token] });
        if (resourceType === 'DocumentReference' && id === spec.id) {
            return {
                resourceType: 'DocumentReference',
                id,
                type: { coding: [{ system: 'http://loinc.org', code: '34109-9', display: 'Note' }] },
                date: '2025-04-01T10:00:00Z',
                content: [
                    {
                        attachment: {
                            contentType: 'text/plain',
                            data: Buffer.from(spec.text, 'utf8').toString('base64'),
                        },
                    },
                ],
                context: spec.encounterRef ? { encounter: [{ reference: spec.encounterRef }] } : undefined,
            } as T;
        }
        return original<T>(resourceType, id, token);
    };
}
