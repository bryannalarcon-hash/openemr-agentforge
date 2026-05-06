/**
 * Class-guideline verification — citations sourced from a RAG-retrieved
 * clinical-guideline chunk. The retrieval layer (Voyage embed + pgvector
 * hybrid search + Cohere rerank) has already validated the chunk exists
 * and supplied the chunk_id; the citation chain captures the
 * authoritative source URL via the ingest pipeline.
 *
 * Like class-document, this is a shape-check pass-through. A full
 * implementation would refetch the chunk by `field_or_chunk_id` and
 * judge "does the claim summary align with the chunk text?" — see
 * W2_ARCHITECTURE.md §3.4 for the deferred wiring.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { ClaimVerification } from '../types/verify.ts';

export interface VerifyClassGuidelineArgs {
  readonly citation: Citation;
}

export function verifyClassGuideline(args: VerifyClassGuidelineArgs): ClaimVerification {
  const { citation } = args;

  if (!citation.resourceType || citation.resourceType.length === 0) {
    return {
      citation,
      class: 'class-guideline',
      pass: false,
      reason: 'missing_resource_type',
    };
  }
  if (!citation.resourceId || citation.resourceId.length === 0) {
    return {
      citation,
      class: 'class-guideline',
      pass: false,
      reason: 'missing_resource_id',
    };
  }
  if (!citation.quote_or_value || citation.quote_or_value.length === 0) {
    return {
      citation,
      class: 'class-guideline',
      pass: false,
      reason: 'missing_quote_or_value',
    };
  }

  return {
    citation,
    class: 'class-guideline',
    pass: true,
    evidence: {
      kind: 'guideline_citation',
      guidelineId: citation.resourceId,
      pageOrSection: citation.page_or_section ?? null,
      chunkId: citation.field_or_chunk_id ?? null,
      quoteOrValue: citation.quote_or_value,
    },
  };
}
