/**
 * Citation wire-format normalization. Closes W2 spec Req 5
 * (memory-bank/spec_audit.md):
 *
 *   - Adds `source_id` alias === `resourceId` on every citation.
 *     The W2 spec calls the field `source_id`; the TS Citation type
 *     uses `resourceId` (W1 legacy). Wire shape carries both so the
 *     spec contract holds without breaking in-process consumers
 *     (panel.js still reads `resourceId` to drive the citation
 *     modal).
 *
 *   - Default-populates the three minimum-shape extension fields
 *     (page_or_section, field_or_chunk_id, quote_or_value) on FHIR
 *     citations only. Document and guideline citations come through
 *     the VLM extractor / citation_finder with these fields already
 *     set; the helper does not overwrite them. Non-FHIR citations
 *     missing extension fields are left as-is so the upstream gap
 *     stays visible instead of being papered over with FHIR-style
 *     fallbacks.
 *
 * Applied at the SSE serialization boundary (chat.ts writeEvent on
 * `type: 'final'` events) and the briefing-route JSON response
 * (briefing.ts). The helper returns a new array — sub-agent state
 * may still hold references to the original Citation objects.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';

/**
 * Wire-shape Citation. The runtime adds `source_id` (a property the
 * TS Citation type doesn't declare) so a JSON.stringify on the
 * wire-shape produces both keys. Cast at the boundary; in-process
 * consumers continue to use `Citation.resourceId`.
 */
type WireCitation = Citation & { source_id: string };

/**
 * Normalize a list of citations for emission on the wire. Pure —
 * returns a new array, never mutates the input.
 */
export function normalizeCitationsForWire(citations: readonly Citation[]): WireCitation[] {
    return citations.map(normalizeOne);
}

/**
 * Same shape as normalizeCitationsForWire, but takes a whole
 * FinalAnswer and returns a new FinalAnswer with citations
 * normalized in place. Convenience wrapper for the SSE writer in
 * chat.ts and the JSON serializer in briefing.ts.
 */
export function normalizeFinalAnswerForWire(answer: FinalAnswer): FinalAnswer {
    return {
        ...answer,
        citations: normalizeCitationsForWire(answer.citations) as unknown as Citation[],
    };
}

function normalizeOne(c: Citation): WireCitation {
    // source_type defaults to 'fhir' per the type comment. Treat
    // explicit 'fhir' AND missing source_type as FHIR for default
    // population — that matches the verifier's class-A dispatch.
    const sourceType = c.source_type ?? 'fhir';
    const isFhir = sourceType === 'fhir';

    // Common to all source types: source_id alias.
    const out: WireCitation = {
        ...c,
        source_id: c.resourceId,
    };

    if (!isFhir) return out;

    // FHIR-only defaults — only fill missing fields. The verifier
    // records the FHIR field path on Citation.field; that's the most
    // useful default for both page_or_section and field_or_chunk_id.
    // Fall back to resourceType when no field path was recorded so
    // the wire field is never empty (spec lists it as required).
    const fhirLocator = (c.field && c.field.length > 0) ? c.field : c.resourceType;
    if (out.page_or_section === undefined) {
        out.page_or_section = fhirLocator;
    }
    if (out.field_or_chunk_id === undefined) {
        out.field_or_chunk_id = fhirLocator;
    }
    if (out.quote_or_value === undefined) {
        // The literal value the citation asserts is in the claim
        // text. We don't try to extract just the numeric token —
        // the claim is free-form English and a regex would be
        // fragile. Whole claim is a defensible quote_or_value.
        out.quote_or_value = c.claim;
    }
    return out;
}
