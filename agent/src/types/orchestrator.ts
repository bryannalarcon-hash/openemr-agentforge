/**
 * Orchestrator contract. Defined here (not inside S9) so Wave-2 peers
 * (S10 Pre-warm Worker, S11 HTTP API) can import the type and build
 * against MockOrchestrator before S9 ships its real implementation.
 *
 * @package   AgentForge
 */

import type { FinalAnswer } from './citations.ts';
import type {
  AppointmentId,
  ConversationId,
  PatientId,
  SiteId,
  UserId,
} from './ids.ts';
import type { ToolResult } from './tools.ts';

export type OrchestratorEvent =
  | { type: 'token'; text: string }
  | { type: 'tool_call'; name: string; input: unknown }
  | { type: 'tool_result'; name: string; result: ToolResult }
  | { type: 'final'; answer: FinalAnswer }
  | { type: 'stop'; reason: string };

/**
 * A document attached to the conversation by the user. Carries enough
 * metadata for downstream consumers (citation_finder, prompt builders) to
 * render the chip with the user's filename and to dispatch verification
 * by source type. Plan §6 Group B Δ6.
 */
export interface AttachedDocRef {
  documentId: string;
  docType?: string;
  name?: string;
}

export interface Orchestrator {
  chat(args: {
    conversationId: ConversationId;
    userId: UserId;
    userToken: string;
    patientId: PatientId;
    siteId: SiteId;
    appointmentId?: AppointmentId;
    userMessage: string;
    /**
     * W2: doc ids attached to this conversation (Accept-for-Conversation
     * outcomes). Threaded through to ConversationState.acceptedDocIds so
     * follow-up turns retain the citation chain even if the client-side
     * attachment list is lost (page refresh, panel reload).
     */
    attachedDocIds?: ReadonlyArray<string>;
    /**
     * W2: richer form of attachedDocIds carrying filenames + doc types.
     * When present, supervisor passes these to citation_finder so document
     * citations get `source_doc_name` populated. Plan §6 Group B Δ6.
     */
    attachedDocs?: ReadonlyArray<AttachedDocRef>;
  }): AsyncIterable<OrchestratorEvent>;

  briefing(args: {
    userId: UserId;
    patientId: PatientId;
    siteId: SiteId;
    appointmentId: AppointmentId;
    userToken?: string;
    /** Job role for prompt tailoring; optional. See SystemPromptInputs.clinicianRole. */
    clinicianRole?: string;
  }): Promise<FinalAnswer>;
}
