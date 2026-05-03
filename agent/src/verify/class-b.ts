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

export interface ClassBBatchItem {
  /** The citation we'll report the verdict against. */
  readonly citation: Citation;
  /**
   * Sibling citations sharing the same claim (or just `[citation]` for a
   * single-resource paraphrase). All resources in the group are fetched
   * and presented to the judge as evidence for that claim.
   */
  readonly group: ReadonlyArray<Citation>;
}

export interface ClassBBatchArgs {
  readonly items: ReadonlyArray<ClassBBatchItem>;
  readonly fhir: FhirClient;
  readonly userToken: string;
  readonly judgeLlm: JudgeLlm;
  readonly maxJudgeTokens?: number;
}

/**
 * Batched Class-B verification — judges all items in ONE LLM call.
 *
 * For a list-shaped answer (10 active problems, 7 allergies, etc.) this
 * replaces N sequential judge calls with 1 batched call. Each item still
 * gets its own `ClaimVerification` entry in the returned array (in input
 * order), so per-citation telemetry and failure reporting are preserved.
 *
 * Fetch failures fail just that item (not the whole batch); judge-call
 * failures fail every item that hasn't been resolved yet — a cascading
 * failure here means the LLM is down, not that any single claim is bad.
 */
export async function verifyClassBBatch(args: ClassBBatchArgs): Promise<ClaimVerification[]> {
  const { items, fhir, userToken, judgeLlm } = args;
  const out: ClaimVerification[] = new Array(items.length);

  // Fetch every cited resource. A fetch failure marks just that item as
  // failed and continues — the rest of the batch can still be judged.
  const fetched: Array<{ resources: unknown[] | null; error?: string }> = [];
  for (const item of items) {
    const resources: unknown[] = [];
    let failure: string | null = null;
    for (const c of item.group) {
      try {
        // eslint-disable-next-line no-await-in-loop -- audit-trail order matters
        resources.push(await fhir.fetchResource(c.resourceType, c.resourceId, userToken));
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    fetched.push(failure === null ? { resources } : { resources: null, error: failure });
  }

  // Build the batch. Items with fetch failures are pre-resolved and
  // excluded from the judge call (saves tokens + matches per-item
  // failure attribution).
  const judgeItems: Array<{ prompt: string; resources: unknown[] }> = [];
  const judgeIndexFor: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const f = fetched[i]!;
    const item = items[i]!;
    if (f.resources === null) {
      out[i] = {
        citation: item.citation,
        class: 'class-b-derived',
        pass: false,
        reason: 'fetch_failed',
        evidence: { error: f.error },
      };
      continue;
    }
    judgeItems.push({ prompt: buildClassBPrompt(item.citation.claim), resources: f.resources });
    judgeIndexFor.push(i);
  }

  if (judgeItems.length === 0) {
    return out;
  }

  let batchResult: { verdicts: ReadonlyArray<{ verdict: boolean; reasoning?: string }>; tokensUsed: number };
  try {
    const callArgs: { items: typeof judgeItems; maxTokens?: number } = { items: judgeItems };
    if (args.maxJudgeTokens !== undefined) callArgs.maxTokens = args.maxJudgeTokens;
    batchResult = await judgeLlm.judgeBatch(callArgs);
  } catch (err) {
    // Judge call failed — every item that was awaiting a verdict fails
    // with the same reason. The verifier surfaces this as an internal
    // error per-item rather than crashing the whole verification.
    const reason = err instanceof Error ? err.message : String(err);
    for (const idx of judgeIndexFor) {
      out[idx] = {
        citation: items[idx]!.citation,
        class: 'class-b-derived',
        pass: false,
        reason: 'judge_failed',
        evidence: { error: reason },
      };
    }
    return out;
  }

  // Distribute verdicts back to their original positions.
  for (let j = 0; j < judgeIndexFor.length; j += 1) {
    const origIdx = judgeIndexFor[j]!;
    const verdict = batchResult.verdicts[j]!;
    const item = items[origIdx]!;
    out[origIdx] = {
      citation: item.citation,
      class: 'class-b-derived',
      pass: verdict.verdict,
      ...(verdict.verdict ? {} : { reason: verdict.reasoning ?? 'judge_disagreed' }),
      evidence: {
        groupSize: item.group.length,
        ...(verdict.reasoning !== undefined ? { reasoning: verdict.reasoning } : {}),
        // tokensUsed is the WHOLE batch's spend; surfaced once per verdict
        // so the per-item evidence carries enough to attribute cost.
        batchTokensUsed: batchResult.tokensUsed,
        batchSize: judgeItems.length,
      },
    };
  }

  return out;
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
