/**
 * Citation and FinalAnswer contracts. Every claim in a final answer is
 * cited; the verification layer (S6) rejects answers that fail per-claim
 * checks before they reach the user.
 *
 * @package   AgentForge
 */

/**
 * Citation source provenance. Reserved for the W2 multimodal expansion:
 *
 *  - 'fhir'      (default): legacy W1 citation pointing at a FHIR resource.
 *                The Verifier dispatches via Class A / B / C as today.
 *  - 'document' : extracted-fact citation from a VLM-processed PDF
 *                (DocumentReference + page + bbox + quote).
 *  - 'guideline': RAG-retrieved chunk from the clinical-guideline corpus.
 *
 * The field is OPTIONAL and defaults to 'fhir' when absent so existing W1
 * call sites continue to work unchanged. The Verifier's class dispatch
 * inspects this field when present.
 */
export type CitationSourceType = 'fhir' | 'document' | 'guideline';

export interface Citation {
  resourceType: string;
  resourceId: string;
  claim: string;
  field?: string;
  sourceVersionId?: string;
  /** W2 source-type extension. Defaults to 'fhir' when omitted. */
  source_type?: CitationSourceType;
  /** W2: human-readable section, page, FHIR field path, or chunk locator. */
  page_or_section?: string;
  /** W2: stable identifier for the cited fragment (chunk_id, lab_row_3, etc.). */
  field_or_chunk_id?: string;
  /** W2: literal value or short verbatim quote supporting the claim. */
  quote_or_value?: string;
  /** W2 document-only: bounding box on the source PDF [x0, y0, x1, y1]. */
  bbox?: readonly [number, number, number, number];
  /** W2 supervisor: judge_b verdict. `true` = source-checked and supports the
   *  claim. `false` = quote not found / weak match — the chip renders with a
   *  warning glyph and the `label` below explains why. Absent until judge_b
   *  has run. */
  verified?: boolean;
  /** W2 supervisor: human-readable label for unverified citations
   *  (e.g. "<unverified>", "<source not found>"). Absent on verified or
   *  unjudged citations. */
  label?: string;
  /** W2 document-only: original uploaded filename (e.g. "p01-chen-lipid-panel.pdf").
   *  Surfaced as the chip label so the user sees the file they uploaded
   *  instead of an internal page-or-section locator. The supervisor's
   *  citation_finder populates this from the conversation's attached-docs
   *  context (panel.js → AttachedDocRef.name → buildAttachmentContext).
   *  Absent on `source_type='fhir'` or `'guideline'` citations. */
  source_doc_name?: string;
}

export type AnswerConfidence = 'high' | 'medium' | 'low';

export interface FinalAnswer {
  answer: string;
  citations: Citation[];
  confidence: AnswerConfidence;
  uncertainties?: string[];
  refusals?: { topic: string; reason: string }[];
}
