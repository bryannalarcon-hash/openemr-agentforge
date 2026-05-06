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

// Field paths that point at human-readable SNOMED/LOINC/etc. *display*
// labels (NOT codes). Class A would compare these literally — and any LLM
// paraphrase ("Type 2 diabetes" vs the SNOMED display "Diabetes mellitus
// type 2 (disorder)") fails. Route them through the semantic judge instead.
//
// Matches: paths ending in `.display` or `.text`. Conservative on purpose —
// numeric (`valueQuantity.value`), date (`onsetDateTime`), enum
// (`clinicalStatus.coding.0.code`), and identifier-code fields stay on
// Class A where strict equality is the right check.
const DISPLAY_FIELD_RE = /(?:^|\.)(display|text)$/i;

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
  // W2 source_type dispatch — checked first because document and guideline
  // citations should NEVER fall through to a FHIR refetch (the resource_id
  // is a DocumentReference id for local uploads, not a server-resolvable
  // FHIR id, and the guideline chunk lives in pgvector, not FHIR).
  if (citation.source_type === 'document') {
    return 'class-document';
  }
  if (citation.source_type === 'guideline') {
    return 'class-guideline';
  }

  // Class C — knowledge-asset resourceType + dose-shaped claim.
  // Checked before A/B because a citation with `field: 'doseQuantity.value'`
  // on a MedicationRequest with a "max dose" claim should still rule-engine.
  if (
    KNOWLEDGE_ASSET_RESOURCE_TYPES.has(citation.resourceType)
    && DOSE_CLAIM_RE.test(citation.claim)
  ) {
    return 'class-c-rule';
  }

  // Class B (display-label paraphrase) — when the cited field is a
  // human-readable display string, prefer the semantic judge to literal
  // equality. SNOMED/LOINC display strings ("(disorder)", "(finding)",
  // word-order variants) almost never byte-match an LLM's natural
  // paraphrase, so Class A would silently drop list answers item-by-item.
  // Checked before the generic `field` → A so this wins.
  if (citation.field !== undefined && DISPLAY_FIELD_RE.test(citation.field)) {
    return 'class-b-derived';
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

  // Default (no field, no multi-resource sibling) — route to Class B. The
  // semantic judge can verify "does this claim fairly represent this
  // resource?" without a field path. Sending it to Class A here would just
  // bail with "class-a requires citation.field to be set" and silently
  // drop the citation, which is exactly the failure mode we hit on list
  // answers when the LLM omits `field` (it usually does, since the SFA
  // schema makes `field` optional).
  return 'class-b-derived';
}
