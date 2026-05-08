/**
 * Verification reason taxonomy.
 *
 * Free-form judge-LLM reasoning can echo PHI from FHIR resources (the LLM
 * may say "patient X has value Y which doesn't match"). To keep span
 * attributes safe, we map each per-claim outcome to a token from this
 * closed set before it reaches Langfuse via `setAttribute`. The verbose
 * reasoning still lives in the API response body (which is OpenEMR's
 * audited surface) — only the structured token is exported to telemetry.
 *
 * Tokens fall into two layers:
 *
 *   verifier (class-A/B/C/document/guideline → run inside SFA)
 *     'fetch_failed'        — re-fetch of cited FHIR resource failed
 *     'judge_disagreed'     — judge LLM voted false (Class B)
 *     'judge_failed'        — judge LLM call threw or batch errored
 *     'field_mismatch'      — Class A field did not equal expected value
 *     'class_a_no_field'    — Class A citation missing `.field` path
 *     'shape_invalid'       — Class document/guideline shape check failed
 *     'prescriptive_lang'   — recommendation detector flagged the answer
 *     'classification_unsupported' — claim class outside the dispatch table
 *     'unknown_verify_fail' — fallback for any other reason string
 *
 *   judge_b (post-SFA per-citation pass)
 *     'fhir_class_failed'           — relabel from class-A/B/C verifier failures
 *     'document_shape_failed'       — verifyClassDocument shape check failed
 *     'guideline_shape_failed'      — verifyClassGuideline shape check failed
 *     'guideline_source_not_found'  — couldn't fetch the guideline chunk
 *     'guideline_judge_disagreed'   — judge LLM voted unverified for guideline
 *     'verified'                    — citation passed (success label)
 *
 * @package   AgentForge
 */

/** Verifier-side reason tokens (per-claim, inside SFA). */
export const VERIFIER_REASON_TOKENS = [
  'fetch_failed',
  'judge_disagreed',
  'judge_failed',
  'field_mismatch',
  'class_a_no_field',
  'shape_invalid',
  'prescriptive_lang',
  'classification_unsupported',
  'unknown_verify_fail',
] as const;

export type VerifierReason = (typeof VERIFIER_REASON_TOKENS)[number];

/** judge_b-side reason tokens (post-SFA per-citation pass). */
export const JUDGE_B_REASON_TOKENS = [
  'verified',
  'fhir_class_failed',
  'document_shape_failed',
  'guideline_shape_failed',
  'guideline_source_not_found',
  'guideline_judge_disagreed',
] as const;

export type JudgeBReason = (typeof JUDGE_B_REASON_TOKENS)[number];

/**
 * Map a verifier `ClaimVerification.reason` (which may be a free-form
 * judge-LLM string) to a safe structured token. Recognized shorthand
 * codes pass through; anything else collapses to 'unknown_verify_fail'
 * (we don't forward arbitrary text to telemetry).
 */
export function classifyVerifierReason(reason: string | undefined): VerifierReason {
  if (reason === undefined) return 'unknown_verify_fail';
  switch (reason) {
    case 'fetch_failed':
    case 'judge_disagreed':
    case 'judge_failed':
    case 'field_mismatch':
    case 'prescriptive_language':
      // 'prescriptive_language' is the historical reason string from the
      // recommendation detector; map it to the shorter token name for
      // telemetry consistency.
      return reason === 'prescriptive_language' ? 'prescriptive_lang' : reason;
    case 'classification_unsupported':
      return 'classification_unsupported';
  }
  if (reason.startsWith('class-a requires')) {
    return 'class_a_no_field';
  }
  if (reason.startsWith('shape:')) {
    return 'shape_invalid';
  }
  // Free-form text from a judge LLM — fold to judge_disagreed since this
  // path is only hit when verdict.verified === false.
  return 'judge_disagreed';
}

/**
 * Tally a list of per-claim reason tokens into a `{token: count}` object
 * suitable for a span attribute. Tokens not present in the input are
 * omitted (not zero-padded) so the attribute stays compact.
 */
export function tallyReasons<T extends string>(
  reasons: ReadonlyArray<T>,
): Record<string, number> {
  const tally: Record<string, number> = {};
  for (const r of reasons) {
    tally[r] = (tally[r] ?? 0) + 1;
  }
  return tally;
}
