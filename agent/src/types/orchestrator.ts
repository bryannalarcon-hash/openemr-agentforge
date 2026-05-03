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

export interface Orchestrator {
  chat(args: {
    conversationId: ConversationId;
    userId: UserId;
    userToken: string;
    patientId: PatientId;
    siteId: SiteId;
    appointmentId?: AppointmentId;
    userMessage: string;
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
