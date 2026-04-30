/**
 * Verification-layer contracts. The Verifier (S6) re-checks every cited
 * claim before a FinalAnswer renders. Class A is direct field equality,
 * Class B is semantic-judge LLM, Class C is rule-engine (e.g. max-dose).
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from './citations.ts';
import type { FhirClient } from './fhir-client.ts';
import type { PatientId, UserId } from './ids.ts';
import type { KnowledgeAssets } from './knowledge.ts';

export type ClaimClass = 'class-a-direct' | 'class-b-derived' | 'class-c-rule';

export interface ClaimVerification {
  citation: Citation;
  class: ClaimClass;
  pass: boolean;
  reason?: string;
  evidence?: unknown;
}

export interface VerificationResult {
  pass: boolean;
  perClaim: ClaimVerification[];
  failures: ClaimVerification[];
  durationMs: number;
}

export interface JudgeLlm {
  judge(args: {
    prompt: string;
    resources?: unknown[];
    maxTokens?: number;
  }): Promise<{ verdict: boolean; reasoning?: string; tokensUsed: number }>;
}

export interface VerificationContext {
  patientId: PatientId;
  userId: UserId;
  authToken: string;
  fhir: FhirClient;
  knowledge: KnowledgeAssets;
  judgeLlm: JudgeLlm;
}

export interface Verifier {
  verify(
    answer: FinalAnswer,
    ctx: VerificationContext,
  ): Promise<VerificationResult>;
}
