/**
 * Claim-class detector. Given a Citation (and surrounding context), returns
 * the ClaimClass that drives verification dispatch:
 *
 *   - `field` set                 → Class A (direct field equality)
 *   - resourceType is a known
 *     knowledge-asset target with
 *     a dose-comparison claim     → Class C (rule engine)
 *   - the same `claim` text spans
 *     multiple cited resources    → Class B (semantic judge)
 *   - default                     → Class A
 *
 * The detector is intentionally per-citation rather than per-claim because
 * the public Citation shape (one per row) does not carry an explicit "this
 * citation belongs to multi-resource claim X" link — we approximate Class B
 * by looking at the sibling citations that share the same `claim` string.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { ClaimClass } from '../types/verify.ts';

const KNOWLEDGE_ASSET_RESOURCE_TYPES = new Set<string>([
  // Resource types whose claims may reference dose / max-dose tables.
  'MedicationRequest',
  'MedicationStatement',
  'Medication',
]);

// Words that signal a dose-comparison claim ("max dose ...", "above the
// recommended dose", "exceeds 80 mg/day", etc.). Heuristic — Class C only
// fires when a knowledge-asset resourceType + dose-shaped claim line up.
const DOSE_CLAIM_RE =
  /\b(max(?:imum)?\s+(?:daily\s+)?dose|exceeds?|above|over|under|maximum|recommended\s+(?:max|dose)|mg\s*\/\s*day|mg\s+(?:po\s+)?(?:bid|tid|qid|qd|daily))\b/i;

export interface DetectClaimClassOptions {
  /**
   * The full citation list from the FinalAnswer being verified. Used to
   * detect Class B (multiple resources cited under the same claim text).
   * Optional — the detector still works for single-citation claims.
   */
  readonly siblings?: ReadonlyArray<Citation>;
}

function citationKey(c: Citation): string {
  return `${c.resourceType}/${c.resourceId}`;
}

function siblingCount(citation: Citation, siblings: ReadonlyArray<Citation>): number {
  // Count citations that share the same claim text but point at a different resource.
  const self = citationKey(citation);
  let count = 0;
  for (const s of siblings) {
    if (s.claim === citation.claim && citationKey(s) !== self) {
      count += 1;
    }
  }
  return count;
}

export function detectClaimClass(
  citation: Citation,
  options: DetectClaimClassOptions = {},
): ClaimClass {
  // Class C — knowledge-asset resourceType + dose-shaped claim.
  // Checked before A/B because a citation with `field: 'doseQuantity.value'`
  // on a MedicationRequest with a "max dose" claim should still rule-engine.
  if (
    KNOWLEDGE_ASSET_RESOURCE_TYPES.has(citation.resourceType)
    && DOSE_CLAIM_RE.test(citation.claim)
  ) {
    return 'class-c-rule';
  }

  // Class A — direct field equality.
  if (citation.field !== undefined && citation.field.length > 0) {
    return 'class-a-direct';
  }

  // Class B — same claim text, multiple distinct resources cited.
  const siblings = options.siblings ?? [];
  if (siblings.length > 0 && siblingCount(citation, siblings) >= 1) {
    return 'class-b-derived';
  }

  // Default — single resource, no field path → fall back to Class A and let
  // the field-comparison layer report a parse failure if it cannot proceed.
  return 'class-a-direct';
}
