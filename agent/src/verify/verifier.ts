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
import { verifyClassBBatch, type ClassBBatchItem } from './class-b.ts';
import { verifyClassC } from './class-c.ts';
import { verifyClassDocument } from './class-document.ts';
import { verifyClassGuideline } from './class-guideline.ts';
import { detectClaimClass } from './class-detector.ts';
import { detectRecommendation } from './recommendation-detector.ts';
import { classifyVerifierReason, tallyReasons } from './verify-reason.ts';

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
    verifierClass: 'A' | 'B' | 'C' | 'document' | 'guideline',
    fn: () => Promise<ClaimVerification>,
  ): Promise<ClaimVerification> {
    if (this.tracer === undefined) return fn();
    return this.tracer.span(
      `verify.class-${verifierClass.toLowerCase()}`,
      async (span) => {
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
            // verifyReason is a structured token (closed set, never free-form
            // judge text) so a grader can filter Langfuse on it. The verbose
            // reason (which may echo PHI from FHIR resources) stays in the
            // API response body, never on a span.
            const token = classifyVerifierReason(result.reason);
            span.setAttribute('verifyReason', token);
            span.setStatus('error', `verify-fail:${token}`);
          }
          return result;
        } catch (err) {
          // Real internal error — verifier itself crashed, not a claim being
          // rejected. Distinct from a normal verify-fail.
          span.setAttribute('durationMs', this.now() - start);
          span.setStatus('error', err instanceof Error ? err.message : 'verify_failed');
          throw err;
        }
      },
      { verifierClass },
    );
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

    // Stage 2 — per-citation dispatch. Class A and C run inline (they
    // don't call out to the judge LLM, so per-citation latency is fine).
    // Class B citations are collected and run as a SINGLE batched judge
    // call at the end — for a 10-item list answer this is one LLM round
    // trip instead of ten.
    const groups = groupByClaim(answer.citations);
    const perClaim: ClaimVerification[] = new Array(answer.citations.length);

    // Track Class B citations for batched dispatch. Index records where
    // to write the verdict back into perClaim once the batch returns.
    const classBIndices: number[] = [];
    const classBItems: ClassBBatchItem[] = [];

    for (let i = 0; i < answer.citations.length; i += 1) {
      const citation = answer.citations[i]!;
      const detectedClass = detectClaimClass(citation, { siblings: answer.citations });

      switch (detectedClass) {
        case 'class-a-direct':
          // eslint-disable-next-line no-await-in-loop -- audit-trail order matters
          perClaim[i] = await this.withVerifierSpan('A', () => verifyClassA({
            citation,
            fhir: ctx.fhir,
            userToken: ctx.authToken,
          }));
          break;
        case 'class-b-derived':
          // Defer — collected for the batched call below. Order in the
          // collected list is the natural sibling-grouping order (a
          // group's first occurrence wins; later occurrences fall under
          // the same group).
          classBIndices.push(i);
          classBItems.push({ citation, group: groups.get(citation.claim) ?? [citation] });
          break;
        case 'class-c-rule':
          // eslint-disable-next-line no-await-in-loop
          perClaim[i] = await this.withVerifierSpan('C', () => verifyClassC({
            citation,
            knowledge: ctx.knowledge,
            fhir: ctx.fhir,
            userToken: ctx.authToken,
          }));
          break;
        case 'class-document':
          // Pass-through shape check. The extraction itself was validated
          // by Ajv at /extract time; the citation triple
          // (resource_id + page_or_section + quote_or_value) was captured
          // there. We only ensure the LLM forwarded those fields.
          // eslint-disable-next-line no-await-in-loop
          perClaim[i] = await this.withVerifierSpan('document', async () => verifyClassDocument({ citation }));
          break;
        case 'class-guideline':
          // Pass-through shape check. The chunk was retrieved from the
          // indexed corpus and ranked at retrieval time.
          // eslint-disable-next-line no-await-in-loop
          perClaim[i] = await this.withVerifierSpan('guideline', async () => verifyClassGuideline({ citation }));
          break;
      }
    }

    // Run the batched Class B call (if any). One span wraps the whole
    // batch so Langfuse shows "verify.class-b.batch" with batchSize +
    // pass-rate attributes; the judge generation it triggers attaches
    // to the same trace via AsyncLocalStorage.
    if (classBItems.length > 0) {
      const verdicts = await this.withClassBBatchSpan(classBItems.length, () => verifyClassBBatch({
        items: classBItems,
        fhir: ctx.fhir,
        userToken: ctx.authToken,
        judgeLlm: ctx.judgeLlm,
        ...(this.maxJudgeTokens !== undefined ? { maxJudgeTokens: this.maxJudgeTokens } : {}),
      }));
      for (let j = 0; j < classBIndices.length; j += 1) {
        perClaim[classBIndices[j]!] = verdicts[j]!;
      }
    }

    const failures = perClaim.filter((v) => !v.pass);
    return {
      pass: failures.length === 0,
      perClaim,
      failures,
      durationMs: this.now() - start,
    };
  }

  /**
   * Wrap the batched Class B dispatch in a single span. Reports
   * batchSize, pass count, and durationMs. The judge LLM call(s) made
   * inside nest under this span via AsyncLocalStorage so the Langfuse
   * waterfall renders judge generations as descendants, not siblings.
   */
  private async withClassBBatchSpan(
    batchSize: number,
    fn: () => Promise<ClaimVerification[]>,
  ): Promise<ClaimVerification[]> {
    if (this.tracer === undefined) return fn();
    return this.tracer.span(
      'verify.class-b.batch',
      async (span) => {
        const startMs = this.now();
        try {
          const verdicts = await fn();
          const passCount = verdicts.filter((v) => v.pass).length;
          span.setAttribute('durationMs', this.now() - startMs);
          span.setAttribute('passCount', passCount);
          span.setAttribute('failCount', verdicts.length - passCount);
          span.setAttribute('verificationPass', passCount === verdicts.length);
          // Per-claim failure reasons folded into a tally so the Langfuse
          // span shows e.g. {judge_disagreed: 2, fetch_failed: 1} instead
          // of an opaque "3 failed". Without this, the only way to see why
          // a batched item failed was to inspect the response body — and
          // the response body isn't sent to Langfuse.
          const failReasons = verdicts
            .filter((v) => !v.pass)
            .map((v) => classifyVerifierReason(v.reason));
          if (failReasons.length > 0) {
            span.setAttribute('unverifiedReasons', tallyReasons(failReasons));
          }
          if (passCount === verdicts.length) {
            span.setStatus('ok');
          } else {
            span.setStatus('error', `verify-fail:${verdicts.length - passCount}-of-${verdicts.length}`);
          }
          return verdicts;
        } catch (err) {
          span.setAttribute('durationMs', this.now() - startMs);
          span.setStatus('error', err instanceof Error ? err.message : 'verify_failed');
          throw err;
        }
      },
      { verifierClass: 'B', batchSize },
    );
  }
}

/**
 * Factory entry point. Mirrors the `MockVerifier` ergonomics: one call,
 * returns a wired-up verifier ready to consume.
 */
export function buildVerifier(deps: BuildVerifierDeps = {}): Verifier {
  return new DefaultVerifier(deps);
}
