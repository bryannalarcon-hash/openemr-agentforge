/**
 * Citation and FinalAnswer contracts. Every claim in a final answer is
 * cited; the verification layer (S6) rejects answers that fail per-claim
 * checks before they reach the user.
 *
 * @package   AgentForge
 */

export interface Citation {
  resourceType: string;
  resourceId: string;
  claim: string;
  field?: string;
  sourceVersionId?: string;
}

export type AnswerConfidence = 'high' | 'medium' | 'low';

export interface FinalAnswer {
  answer: string;
  citations: Citation[];
  confidence: AnswerConfidence;
  uncertainties?: string[];
  refusals?: { topic: string; reason: string }[];
}
