/**
 * Shared helpers for orchestrator unit + eval tests.
 *
 * @package   AgentForge
 */

import type { ConversationState } from '../../../src/types/conversation.ts';
import type { ToolContext } from '../../../src/types/tools.ts';
import {
    appointmentId,
    conversationId,
    patientId,
    siteId,
    userId,
    type AppointmentId,
    type ConversationId,
    type PatientId,
    type SiteId,
    type UserId,
} from '../../../src/types/ids.ts';
import {
    MockFhirClient,
    MockKnowledgeAssets,
    MockPatientContextLoader,
} from '../../../src/fixtures/mocks/index.ts';

export const TEST_PATIENT_ID = 'patient-elena-rivera';

export interface IdBundle {
    convId: ConversationId;
    uid: UserId;
    pid: PatientId;
    site: SiteId;
    appt: AppointmentId;
}

export function ids(overrides: Partial<{ patient: string; conv: string; user: string; site: string; appt: string }> = {}): IdBundle {
    return {
        convId: conversationId(overrides.conv ?? 'conv-test-1'),
        uid: userId(overrides.user ?? 'user-test-1'),
        pid: patientId(overrides.patient ?? TEST_PATIENT_ID),
        site: siteId(overrides.site ?? 'default'),
        appt: appointmentId(overrides.appt ?? 'appt-test-1'),
    };
}

export async function buildToolContext(patient: string = TEST_PATIENT_ID): Promise<{
    ctx: ToolContext;
    fhir: MockFhirClient;
    knowledge: MockKnowledgeAssets;
}> {
    const fhir = new MockFhirClient();
    const knowledge = new MockKnowledgeAssets();
    const loader = new MockPatientContextLoader(fhir);
    const idb = ids({ patient });
    const bundle = await loader.load({
        site: idb.site,
        userId: idb.uid,
        userToken: 'tok-test',
        patientId: idb.pid,
    });
    fhir.reset();
    return {
        ctx: {
            patientId: idb.pid,
            userId: idb.uid,
            siteId: idb.site,
            bundle,
            authToken: 'tok-test',
            fhir,
            knowledge,
        },
        fhir,
        knowledge,
    };
}

export function emptyConversationState(idb: IdBundle): ConversationState {
    const now = new Date();
    return {
        id: idb.convId,
        patientId: idb.pid,
        userId: idb.uid,
        siteId: idb.site,
        messages: [],
        toolCalls: [],
        startedAt: now.toISOString(),
        lastActivityAt: now.toISOString(),
        ttlExpiresAt: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    };
}
