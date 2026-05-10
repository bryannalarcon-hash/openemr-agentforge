/**
 * Tool-layer contracts. Tools are functions the LLM can dispatch; each
 * resolves to a ToolResult that the orchestrator surfaces back to the model
 * as a `tool_result` content block.
 *
 * @package   AgentForge
 */

import type { PatientBundle } from './bundle.ts';
import type { Citation } from './citations.ts';
import type { FhirClient } from './fhir-client.ts';
import type {
  AppointmentId,
  PatientId,
  SiteId,
  UserId,
} from './ids.ts';
import type { KnowledgeAssets } from './knowledge.ts';

// JSONSchema is a cross-cutting type — kept loose because the only consumer
// is the Anthropic SDK, which validates against its own runtime schema. We
// describe the surface but do not police its internals.
export type JSONSchema = {
  type?: string | string[];
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema | JSONSchema[];
  enum?: unknown[];
  description?: string;
  additionalProperties?: boolean | JSONSchema;
  [key: string]: unknown;
};

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: JSONSchema;
}

export interface ToolContext {
  patientId: PatientId;
  userId: UserId;
  appointmentId?: AppointmentId;
  siteId: SiteId;
  bundle: PatientBundle;
  authToken: string;
  fhir: FhirClient;
  knowledge: KnowledgeAssets;
}

export type ToolStatus = 'ok' | 'not_found' | 'error' | 'denied';

export interface ToolResult {
  status: ToolStatus;
  data?: unknown;
  error?: string;
  citations?: Citation[];
  /**
   * Optional attributes the loop runner should copy onto the surrounding
   * tool span before ending it. Lets a tool surface inspectable routing
   * decisions (e.g., `tier: 'session' | 'db' | 'vlm'` from the
   * three-tier extraction cache) without reaching into the tracer
   * directly. Values must be PHI-scrubbed by the tool — the runner
   * does not re-scrub.
   */
  spanAttrs?: Record<string, unknown>;
}

export interface ToolHandler {
  definition: ToolDefinition;
  execute(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export interface ToolRegistry {
  list(): ToolDefinition[];
  get(name: string): ToolHandler | undefined;
  has(name: string): boolean;
}
