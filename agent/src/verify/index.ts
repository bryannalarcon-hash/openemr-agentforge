/**
 * S6 Verification Layer — barrel export.
 *
 * Production `Verifier` implementation that re-fetches every cited resource
 * (bypassing caches by design) and dispatches per ClaimClass:
 *
 *   - Class A — direct-attribute (string-equal field comparison)
 *   - Class B — derived/synthesized (semantic-judge LLM)
 *   - Class C — domain-constraint (rule engine, e.g. max-dose)
 *
 * A recommendation detector runs once over `answer.answer` text up front;
 * prescriptive language flips ALL claims to fail with reason
 * `'prescriptive_language'` per ARCHITECTURE.md §5.4a.
 *
 * @package   AgentForge
 */

export { verifyClassA } from './class-a.ts';
export { verifyClassB } from './class-b.ts';
export { verifyClassC, parseDrugDose } from './class-c.ts';
export { verifyClassDocument } from './class-document.ts';
export { verifyClassGuideline } from './class-guideline.ts';
export { detectClaimClass } from './class-detector.ts';
export { detectRecommendation } from './recommendation-detector.ts';
export { HaikuJudgeLlm } from './judge-llm.ts';
export type { HaikuJudgeLlmConfig } from './judge-llm.ts';
export { DefaultVerifier, buildVerifier } from './verifier.ts';
export type { BuildVerifierDeps } from './verifier.ts';
