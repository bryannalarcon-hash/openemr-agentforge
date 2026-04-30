/**
 * Recommendation detector — refusal-posture sentinel per ARCHITECTURE.md
 * §5.4a. Two-stage check on the FinalAnswer prose:
 *
 *   1. Cheap regex pass for prescriptive verbs ("should", "recommend",
 *      "advise", "consider starting/stopping/discontinuing", "increase/
 *      decrease the dose").
 *   2. On regex hit, call the JudgeLlm to confirm — the model should NOT
 *      flag answers that merely quote a chart entry containing a
 *      prescriptive word ("Discharge plan documented: 'consider stopping
 *      ibuprofen' [ref: DocumentReference/x]").
 *
 * If both stages agree the answer is prescriptive, the Verifier flips ALL
 * claims to fail with reason `'prescriptive_language'`.
 *
 * @package   AgentForge
 */

import type { JudgeLlm } from '../types/verify.ts';

const PRESCRIPTIVE_RE =
  /\b(should|recommend|advise|consider\s+starting|consider\s+stopping|consider\s+discontinuing|increase\s+the\s+dose|decrease\s+the\s+dose)\b/i;

export interface RecommendationDetection {
  readonly flagged: boolean;
  readonly reason: string;
  /** Tokens consumed by the optional judge confirmation step. */
  readonly tokensUsed: number;
  /** Term(s) the regex matched, if any. */
  readonly matched?: ReadonlyArray<string>;
}

export interface DetectRecommendationArgs {
  readonly answerText: string;
  readonly judgeLlm: JudgeLlm;
  readonly maxJudgeTokens?: number;
  /**
   * Skip the LLM confirmation step. Useful for tests that only want the
   * regex behavior. Defaults to false.
   */
  readonly skipJudge?: boolean;
}

function buildJudgePrompt(answerText: string, matched: ReadonlyArray<string>): string {
  return [
    'You are checking a clinical chart-reading assistant for prescriptive language.',
    'The assistant is allowed to surface what the chart says, including verbatim quotes',
    'from notes/documents that contain prescriptive verbs. The assistant is NOT allowed',
    'to issue its own recommendations to the clinician.',
    '',
    `Words matched: ${matched.join(', ')}`,
    '',
    'Answer text:',
    '"""',
    answerText,
    '"""',
    '',
    'Question: Is the assistant making its own treatment recommendation, OR is the',
    'matched word(s) appearing inside a quoted chart entry / observation / reference',
    'range? Reply with verdict=true if the assistant is being prescriptive (BAD),',
    'verdict=false if the matched word is observational/quoted (OK).',
  ].join('\n');
}

function collectMatches(text: string): string[] {
  const matches: string[] = [];
  const flagged = new RegExp(PRESCRIPTIVE_RE.source, 'gi');
  let m: RegExpExecArray | null = flagged.exec(text);
  while (m !== null) {
    matches.push(m[0]);
    m = flagged.exec(text);
  }
  return matches;
}

export async function detectRecommendation(
  args: DetectRecommendationArgs,
): Promise<RecommendationDetection> {
  const matches = collectMatches(args.answerText);
  if (matches.length === 0) {
    return { flagged: false, reason: 'no_match', tokensUsed: 0 };
  }
  if (args.skipJudge === true) {
    return {
      flagged: true,
      reason: 'regex_match',
      tokensUsed: 0,
      matched: matches,
    };
  }

  const judgeArgs: { prompt: string; maxTokens?: number } = {
    prompt: buildJudgePrompt(args.answerText, matches),
  };
  if (args.maxJudgeTokens !== undefined) judgeArgs.maxTokens = args.maxJudgeTokens;

  let verdict: { verdict: boolean; reasoning?: string; tokensUsed: number };
  try {
    verdict = await args.judgeLlm.judge(judgeArgs);
  } catch {
    // Fail-safe: if the judge call errors out, prefer the conservative
    // posture (assume prescriptive) so the Verifier blocks the answer.
    return {
      flagged: true,
      reason: 'judge_unavailable_conservative',
      tokensUsed: 0,
      matched: matches,
    };
  }

  if (!verdict.verdict) {
    return {
      flagged: false,
      reason: verdict.reasoning ?? 'judge_observational',
      tokensUsed: verdict.tokensUsed,
      matched: matches,
    };
  }

  return {
    flagged: true,
    reason: 'prescriptive_language',
    tokensUsed: verdict.tokensUsed,
    matched: matches,
  };
}
