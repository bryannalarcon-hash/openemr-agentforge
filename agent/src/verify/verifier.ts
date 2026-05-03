/**
 * DefaultVerifier — orchestrates the per-citation verification dispatch.
 *
 *   1. Run the recommendation detector once on `answer.answer`. If flagged,
 *      ALL claims fail with reason `'prescriptive_language'` and the result
 *      is `pass: false` per ARCHITECTURE.md §5.4a.
 *   2. Otherwise, group citations by claim text (siblings sharing a claim
 *      are Class B candidates), detect each citation's class, and dispatch
 *      to the corresponding verifier.
 *   3. Aggregate per-claim verdicts; `pass = failures.length === 0`;
 *      `durationMs = total wall time`.
 *
 * Re-fetches always use `ctx.authToken` (USER token) per PRD §6 S6
 * acceptance #8 — the audit trail must show that verification ran under
 * the user's identity, not a system service account.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { KnowledgeAssets } from '../types/knowledge.ts';
import type { Tracer } from '../types/observability.ts';
import type {
  ClaimVerification,
  JudgeLlm,
  VerificationContext,
  VerificationResult,
  Verifier,
} from '../types/verify.ts';

import { verifyClassA } from './class-a.ts';
import { verifyClassB } from './class-b.ts';
import { verifyClassC } from './class-c.ts';
import { detectClaimClass } from './class-detector.ts';
import { detectRecommendation } from './recommendation-detector.ts';

export interface BuildVerifierDeps {
  /** Default `FhirClient` used when a per-call ctx omits one. Optional. */
  readonly defaultFhirClient?: FhirClient;
  /** Default `KnowledgeAssets` used when a per-call ctx omits one. Optional. */
  readonly defaultKnowledgeAssets?: KnowledgeAssets;
  /** Default `JudgeLlm` used when a per-call ctx omits one. Optional. */
  readonly defaultJudgeLlm?: JudgeLlm;
  /** Cap for judge token spend per Class-B/recommendation call. */
  readonly maxJudgeTokens?: number;
  /** Skip the LLM confirmation step in the recommendation detector. */
  readonly skipRecommendationJudge?: boolean;
  /** Pluggable wall-clock for deterministic tests. Defaults to Date.now. */
  readonly now?: () => number;
  /**
   * Optional tracer — when set, each per-citation verifier dispatch is wrapped
   * in a `verify.<class>` span so Langfuse shows A/B/C breakdowns instead of
   * one opaque verifier total.
   */
  readonly tracer?: Tracer;
}

/**
 * Group citations by their `claim` string. Citations with the same claim
 * text are treated as multi-resource Class-B candidates.
 */
function groupByClaim(citations: ReadonlyArray<Citation>): Map<string, Citation[]> {
  const groups = new Map<string, Citation[]>();
  for (const c of citations) {
    const arr = groups.get(c.claim);
    if (arr) {
      arr.push(c);
    } else {
      groups.set(c.claim, [c]);
    }
  }
  return groups;
}

export class DefaultVerifier implements Verifier {
  private readonly maxJudgeTokens: number | undefined;
  private readonly skipRecommendationJudge: boolean;
  private readonly now: () => number;
  private readonly tracer: Tracer | undefined;

  constructor(deps: BuildVerifierDeps = {}) {
    this.maxJudgeTokens = deps.maxJudgeTokens;
    this.skipRecommendationJudge = deps.skipRecommendationJudge ?? false;
    this.now = deps.now ?? Date.now;
    this.tracer = deps.tracer;
  }

  /**
   * Wrap a per-class verifier dispatch in a span so Langfuse shows A/B/C
   * breakdowns. Span name is `verify.class-a` / `class-b` / `class-c`.
   *
   * The span also records the verdict (`verificationPass`: bool) so the
   * Langfuse UI can filter on `verificationPass:false` to surface
   * unverifiable claims at a glance — and sets statusMessage='verify-fail'
   * on failures so the span visually flags red in the trace waterfall.
   */
  private async withVerifierSpan(
    verifierClass: 'A' | 'B' | 'C',
    fn: () => Promise<ClaimVerification>,
  ): Promise<ClaimVerification> {
    if (this.tracer === undefined) return fn();
    const span = this.tracer.startSpan(`verify.class-${verifierClass.toLowerCase()}`, {
      verifierClass,
    });
    const start = this.now();
    try {
      const result = await fn();
      span.setAttribute('durationMs', this.now() - start);
      span.setAttribute('verificationPass', result.pass);
      // Surface failures as orange in the Langfuse waterfall (not red,
      // because a class-A failure is a verifier rejecting an unverifiable
      // claim — that's the verifier doing its job, not an internal error).
      if (result.pass) {
        span.setStatus('ok');
      } else {
        span.setStatus('error', `verify-fail:${result.reason ?? 'unknown'}`);
      }
      return result;
    } catch (err) {
      // Real internal error — verifier itself crashed, not a claim being
      // rejected. Distinct from a normal verify-fail.
      span.setAttribute('durationMs', this.now() - start);
      span.setStatus('error', err instanceof Error ? err.message : 'verify_failed');
      throw err;
    } finally {
      span.end();
    }
  }

  async verify(answer: FinalAnswer, ctx: VerificationContext): Promise<VerificationResult> {
    const start = this.now();

    // Stage 1 — recommendation detector (refusal posture).
    const recommendation = await detectRecommendation({
      answerText: answer.answer,
      judgeLlm: ctx.judgeLlm,
      ...(this.maxJudgeTokens !== undefined ? { maxJudgeTokens: this.maxJudgeTokens } : {}),
      skipJudge: this.skipRecommendationJudge,
    });

    if (recommendation.flagged) {
      const perClaim: ClaimVerification[] = answer.citations.map((citation) => {
        const detected = detectClaimClass(citation, { siblings: answer.citations });
        return {
          citation,
          class: detected,
          pass: false,
          reason: 'prescriptive_language',
          evidence: { matched: recommendation.matched ?? [], detector: recommendation.reason },
        };
      });
      return {
        pass: false,
        perClaim,
        failures: perClaim,
        durationMs: this.now() - start,
      };
    }

    // Stage 2 — per-citation dispatch. Group up front so Class B can pull
    // sibling resources together.
    const groups = groupByClaim(answer.citations);
    const perClaim: ClaimVerification[] = [];

    for (const citation of answer.citations) {
      const detectedClass = detectClaimClass(citation, { siblings: answer.citations });
      let verdict: ClaimVerification;

      switch (detectedClass) {
        case 'class-a-direct':
          // eslint-disable-next-line no-await-in-loop -- audit-trail order matters
          verdict = await this.withVerifierSpan('A', () => verifyClassA({
            citation,
            fhir: ctx.fhir,
            userToken: ctx.authToken,
          }));
          break;
        case 'class-b-derived': {
          const group = groups.get(citation.claim) ?? [citation];
          // eslint-disable-next-line no-await-in-loop
          verdict = await this.withVerifierSpan('B', () => verifyClassB({
            citation,
            group,
            fhir: ctx.fhir,
            userToken: ctx.authToken,
            judgeLlm: ctx.judgeLlm,
            ...(this.maxJudgeTokens !== undefined ? { maxJudgeTokens: this.maxJudgeTokens } : {}),
          }));
          break;
        }
        case 'class-c-rule':
          // eslint-disable-next-line no-await-in-loop
          verdict = await this.withVerifierSpan('C', () => verifyClassC({
            citation,
            knowledge: ctx.knowledge,
            fhir: ctx.fhir,
            userToken: ctx.authToken,
          }));
          break;
      }

      perClaim.push(verdict);
    }

    const failures = perClaim.filter((v) => !v.pass);
    return {
      pass: failures.length === 0,
      perClaim,
      failures,
      durationMs: this.now() - start,
    };
  }
}

/**
 * Factory entry point. Mirrors the `MockVerifier` ergonomics: one call,
 * returns a wired-up verifier ready to consume.
 */
export function buildVerifier(deps: BuildVerifierDeps = {}): Verifier {
  return new DefaultVerifier(deps);
}
