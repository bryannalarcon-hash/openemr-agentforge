/**
 * MockOrchestrator — returns deterministic fixture transcripts for chat()
 * keyed off patientId, and canned FinalAnswers for briefing(). Used by
 * S10 (Pre-warm) and S11 (HTTP API) during parallel build.
 *
 * @package   AgentForge
 */

import type { FinalAnswer } from '../../types/citations.ts';
import type {
  AppointmentId,
  ConversationId,
  PatientId,
  SiteId,
  UserId,
} from '../../types/ids.ts';
import type {
  Orchestrator,
  OrchestratorEvent,
} from '../../types/orchestrator.ts';

const DEFAULT_BRIEFING: FinalAnswer = {
  answer:
    'Patient is established with the clinic. See cited resources for the active problem list and most recent labs.',
  citations: [
    {
      resourceType: 'Condition',
      resourceId: 'cond-elena-t2dm',
      claim: 'Active diagnosis of Type 2 diabetes mellitus',
    },
    {
      resourceType: 'Observation',
      resourceId: 'obs-elena-a1c-2025-03',
      claim: 'Most recent A1C is 7.1%',
      field: 'valueQuantity.value',
    },
  ],
  confidence: 'high',
};

const DEFAULT_TRANSCRIPT: OrchestratorEvent[] = [
  { type: 'tool_call', name: 'get_active_problems', input: {} },
  {
    type: 'tool_result',
    name: 'get_active_problems',
    result: { status: 'ok', data: [] },
  },
  { type: 'token', text: 'Reviewing patient context. ' },
  { type: 'token', text: 'See cited resources for the active problem list.' },
  { type: 'final', answer: DEFAULT_BRIEFING },
];

export class MockOrchestrator implements Orchestrator {
  private readonly transcripts = new Map<string, OrchestratorEvent[]>();
  private readonly briefings = new Map<string, FinalAnswer>();
  public defaultTranscript: OrchestratorEvent[] = DEFAULT_TRANSCRIPT;
  public defaultBriefing: FinalAnswer = DEFAULT_BRIEFING;
  public readonly chatCalls: Array<{
    conversationId: ConversationId;
    patientId: PatientId;
    userMessage: string;
    attachedDocIds?: ReadonlyArray<string>;
  }> = [];
  public readonly briefingCalls: Array<{ patientId: PatientId; appointmentId: AppointmentId }> = [];

  setTranscript(patientId: PatientId, events: OrchestratorEvent[]): void {
    this.transcripts.set(patientId, events);
  }

  setBriefing(patientId: PatientId, answer: FinalAnswer): void {
    this.briefings.set(patientId, answer);
  }

  chat(args: {
    conversationId: ConversationId;
    userId: UserId;
    userToken: string;
    patientId: PatientId;
    siteId: SiteId;
    appointmentId?: AppointmentId;
    userMessage: string;
    attachedDocIds?: ReadonlyArray<string>;
  }): AsyncIterable<OrchestratorEvent> {
    this.chatCalls.push({
      conversationId: args.conversationId,
      patientId: args.patientId,
      userMessage: args.userMessage,
      ...(args.attachedDocIds !== undefined ? { attachedDocIds: args.attachedDocIds } : {}),
    });
    const events = this.transcripts.get(args.patientId) ?? this.defaultTranscript;
    return (async function* () {
      for (const e of events) {
        yield e;
      }
    })();
  }

  async briefing(args: {
    userId: UserId;
    patientId: PatientId;
    siteId: SiteId;
    appointmentId: AppointmentId;
    userToken?: string;
  }): Promise<FinalAnswer> {
    this.briefingCalls.push({ patientId: args.patientId, appointmentId: args.appointmentId });
    return this.briefings.get(args.patientId) ?? this.defaultBriefing;
  }

  reset(): void {
    this.transcripts.clear();
    this.briefings.clear();
    this.chatCalls.length = 0;
    this.briefingCalls.length = 0;
  }
}
