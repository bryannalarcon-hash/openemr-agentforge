/**
 * Class-B verification — semantic-judge. Re-fetches every resource cited
 * under the same claim text and asks the JudgeLlm whether the resources
 * fairly support the claim. The judge prompt follows ARCHITECTURE.md §5.3
 * Class-B example wording: "Given these FHIR resources, does the claim X
 * fairly summarize them?"
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { ClaimVerification, JudgeLlm } from '../types/verify.ts';

export interface ClassBVerifyArgs {
  /** The "anchor" citation we are reporting the verdict against. */
  readonly citation: Citation;
  /**
   * All sibling citations sharing the same claim text (including `citation`
   * itself). The verifier re-fetches each one and presents them as a single
   * resource bundle to the judge.
   */
  readonly group: ReadonlyArray<Citation>;
  readonly fhir: FhirClient;
  readonly userToken: string;
  readonly judgeLlm: JudgeLlm;
  readonly maxJudgeTokens?: number;
}

export function buildClassBPrompt(claim: string): string {
  return [
    'You are verifying a clinical claim against the FHIR resources cited as evidence.',
    `Claim: "${claim}"`,
    '',
    'Question: Given the resources below, does the claim fairly represent them?',
    'A faithful paraphrase of a coded display ("Type 2 diabetes" for a Condition with',
    'display "Diabetes mellitus type 2 (disorder)") IS fair. Inventing detail not in',
    'the resource, or naming a different condition / value, is NOT.',
    '',
    'Reply with a JSON verdict only — true if the resources support the claim,',
    'false if they contradict it or do not support it.',
  ].join('\n');
}

export async function verifyClassB(args: ClassBVerifyArgs): Promise<ClaimVerification> {
  const { citation, group, fhir, userToken, judgeLlm } = args;
  const base: ClaimVerification = {
    citation,
    class: 'class-b-derived',
    pass: false,
  };

  // Re-fetch every cited resource in the group. Even if a single resource is
  // unfetchable we fail the whole claim — Class B is "all evidence, judged
  // together"; partial evidence is not safe.
  const resources: unknown[] = [];
  for (const c of group) {
    try {
      // eslint-disable-next-line no-await-in-loop -- fetches must be observable in order
      const resource = await fhir.fetchResource(c.resourceType, c.resourceId, userToken);
      resources.push(resource);
    } catch (err) {
      return {
        ...base,
        reason: 'fetch_failed',
        evidence: {
          failedResource: `${c.resourceType}/${c.resourceId}`,
          error: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  const prompt = buildClassBPrompt(citation.claim);

  let verdict: { verdict: boolean; reasoning?: string; tokensUsed: number };
  try {
    const judgeArgs: { prompt: string; resources: unknown[]; maxTokens?: number } = {
      prompt,
      resources,
    };
    if (args.maxJudgeTokens !== undefined) judgeArgs.maxTokens = args.maxJudgeTokens;
    verdict = await judgeLlm.judge(judgeArgs);
  } catch (err) {
    return {
      ...base,
      reason: 'judge_failed',
      evidence: { error: err instanceof Error ? err.message : String(err) },
    };
  }

  return {
    citation,
    class: 'class-b-derived',
    pass: verdict.verdict,
    ...(verdict.verdict ? {} : { reason: verdict.reasoning ?? 'judge_disagreed' }),
    evidence: {
      groupSize: group.length,
      tokensUsed: verdict.tokensUsed,
      ...(verdict.reasoning !== undefined ? { reasoning: verdict.reasoning } : {}),
    },
  };
}
