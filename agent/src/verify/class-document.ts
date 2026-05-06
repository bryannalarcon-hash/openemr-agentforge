/**
 * Class-document verification — citations sourced from an extracted
 * document fact (Accept-for-Conversation, Accept-to-DB, or VLM cold-path
 * extractions). The extraction layer already validated the document
 * structure (Ajv schema in `agent/src/schemas/extraction.ts`) and the
 * citation triple (source_id + page_or_section + quote_or_value) was
 * captured at extraction time.
 *
 * What we check here is the SHAPE of the citation, not the content:
 *
 *   1. resource_type is supplied (typically 'DocumentReference').
 *   2. resource_id is non-empty.
 *   3. quote_or_value is non-empty — without a quote there is no citation,
 *      just a reference. We refuse claims without one to keep the
 *      "every claim must be cited" invariant honest.
 *
 * Verifying the quote against the live extraction would require the
 * verifier to hold a reference to the ExtractionSessionStore (which it
 * doesn't today). That cross-cut is a follow-up — see
 * W2_ARCHITECTURE.md §5.2 for the rollout plan.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { ClaimVerification } from '../types/verify.ts';

export interface VerifyClassDocumentArgs {
  readonly citation: Citation;
}

export function verifyClassDocument(args: VerifyClassDocumentArgs): ClaimVerification {
  const { citation } = args;

  if (!citation.resourceType || citation.resourceType.length === 0) {
    return {
      citation,
      class: 'class-document',
      pass: false,
      reason: 'missing_resource_type',
    };
  }
  if (!citation.resourceId || citation.resourceId.length === 0) {
    return {
      citation,
      class: 'class-document',
      pass: false,
      reason: 'missing_resource_id',
    };
  }
  // page_or_section is RECOMMENDED but not load-bearing — some doc types
  // (single-page intake) don't have a useful section locator.
  if (!citation.quote_or_value || citation.quote_or_value.length === 0) {
    return {
      citation,
      class: 'class-document',
      pass: false,
      reason: 'missing_quote_or_value',
    };
  }

  return {
    citation,
    class: 'class-document',
    pass: true,
    evidence: {
      kind: 'document_citation',
      resourceId: citation.resourceId,
      pageOrSection: citation.page_or_section ?? null,
      quoteOrValue: citation.quote_or_value,
    },
  };
}
