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

export type ClaimClass =
  | 'class-a-direct'
  | 'class-b-derived'
  | 'class-c-rule'
  /** W2: claim cited from an extracted document fact (verify against
   *  the persisted OpenEMR row joined with bbox/quote, then judge). */
  | 'class-document'
  /** W2: claim cited from a RAG-retrieved guideline chunk (re-fetch the
   *  chunk by id, then judge that the claim is supported by the chunk). */
  | 'class-guideline';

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

  /**
   * Batched verdict — judges N (claim, resources) pairs in a single LLM
   * call. Returns one verdict per item, in the same order as `items`.
   *
   * Implementations should fall back to N sequential `judge()` calls if
   * batching is not natively supported (the mock does this via the
   * default impl). The Haiku implementation packs all items into one
   * prompt and asks for a JSON array verdict.
   *
   * Used by the verifier to amortize Class B over a list answer — a
   * 10-problem list pays one judge call instead of 10.
   */
  judgeBatch(args: {
    items: ReadonlyArray<{ prompt: string; resources?: unknown[] }>;
    maxTokens?: number;
  }): Promise<{
    verdicts: ReadonlyArray<{ verdict: boolean; reasoning?: string }>;
    tokensUsed: number;
  }>;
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
