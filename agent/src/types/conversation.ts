/**
 * Conversation-state contracts. ConversationStore (S4) persists these
 * across chat turns; the Orchestrator (S9) reads/writes them per turn.
 *
 * @package   AgentForge
 */

import type {
  AppointmentId,
  ConversationId,
  PatientId,
  SiteId,
  UserId,
} from './ids.ts';
import type { ToolResult } from './tools.ts';

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content: string;
      is_error?: boolean;
    };

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string | ContentBlock[];
  timestamp: string;
}

export interface ToolCallRecord {
  id: string;
  toolName: string;
  input: unknown;
  result: ToolResult;
  durationMs: number;
  hash: string;
  timestamp: string;
}

export interface ConversationState {
  id: ConversationId;
  patientId: PatientId;
  userId: UserId;
  appointmentId?: AppointmentId;
  siteId: SiteId;
  messages: ChatMessage[];
  toolCalls: ToolCallRecord[];
  startedAt: string;
  lastActivityAt: string;
  ttlExpiresAt: string;
  /**
   * W2 citation continuity: doc ids the user has Accept-for-Conversation'd
   * for THIS conversation. Persisted server-side so a page refresh, a lost
   * panel.js attachment map, or any other client-side state loss doesn't
   * sever the citation chain on follow-up turns. The chat handler unions
   * this with the request body's `attachedDocs[]` to pick the doc context
   * to inject. Capped at the last N attachments to keep the state bounded.
   */
  acceptedDocIds?: string[];
}
