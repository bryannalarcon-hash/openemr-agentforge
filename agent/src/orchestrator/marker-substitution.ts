/**
 * Q5 Part B — replaceClaimMarkersWithLabels.
 *
 * Substitutes every `[claim:N]` token in the supervisor's draft answer
 * with a short readable label drawn from the citation at marker
 * position N (1-based). After Part A guarantees one citation per
 * marker, this string transform makes the prose self-describing — a
 * reader sees `A1c goal is below 7% *(ADA 2026)*` instead of an
 * opaque `[claim:1]` token, and the citation chip row beneath the
 * answer matches the inline labels.
 *
 * Pure: no I/O, no tracer span, no side effects. Run AFTER
 * citation_finder, BEFORE the answer ships via SSE / submit_final_answer.
 *
 * Position semantics: the supervisor's post-citation_finder citations[]
 * is laid out as
 *
 *   [<pre-existing draft.citations>, <one entry per marker, in order>]
 *
 * — see citation-finder.ts where the marker-driven loop appends to a
 * spread of `draftWithNames.citations`. So marker N maps to
 * `citations[citations.length - markerCount + (N-1)]`. Orphan markers
 * (no matching slot) are stripped silently rather than left visible
 * to the user.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';

/** Human-readable labels for the 9 guideline_ids currently in the corpus.
 *  Unknown ids fall back to the raw resourceId so a chip never renders
 *  as an empty parenthesis. */
const GUIDELINE_LABELS: Readonly<Record<string, string>> = Object.freeze({
    'ada-2026': 'ADA 2026',
    'acc-aha-htn-2017': 'ACC/AHA 2017',
    'cdc-adult-immz-2026': 'CDC ACIP 2026',
    'nhlbi-atp3': 'NHLBI ATP III',
    'uspstf-htn-2021': 'USPSTF BP 2021',
    'uspstf-bc-2024': 'USPSTF Breast 2024',
    'uspstf-crc-2021': 'USPSTF CRC 2021',
    'uspstf-dm2-2021': 'USPSTF Diabetes 2021',
    'uspstf-statin-2022': 'USPSTF Statin 2022',
});

/** The literal label rendered in prose for a Q5 Part A stub citation
 *  (one whose resourceId is the sentinel 'unsourced'). Mirrors what the
 *  amber-warning chip's tooltip says, but shorter for inline use. */
const STUB_LABEL = 'no source found';

/** Match `[claim:N]` and OPTIONALLY one preceding whitespace char. The
 *  leading-space capture lets us replace markers preceded by a space
 *  with a single space + label (no double-space), AND lets orphan
 *  markers be stripped along with their surrounding whitespace so the
 *  prose stays clean. */
const MARKER_RE = /\s?\[claim:(\d+)\]/g;

/** Pure marker-counter — independent of the substitution regex above so
 *  we don't have to peel off the leading-space match. */
const MARKER_COUNT_RE = /\[claim:\d+\]/g;

/**
 * Compute the human-readable label for a citation. The branching
 * mirrors the chip-render logic in panel.js so inline prose and chip
 * row stay consistent.
 */
function labelForCitation(citation: Citation): string {
    if (citation.resourceId === 'unsourced') {
        return STUB_LABEL;
    }
    const sourceType = citation.source_type ?? 'fhir';
    if (sourceType === 'guideline') {
        return GUIDELINE_LABELS[citation.resourceId] ?? citation.resourceId;
    }
    if (sourceType === 'document') {
        const name = citation.source_doc_name;
        if (name !== undefined && name.length > 0) return name;
        return citation.resourceId;
    }
    // source_type === 'fhir' (default)
    return `${citation.resourceType}/${citation.resourceId}`;
}

/** Count [claim:N] markers in `answer` without allocating per-match. */
function countMarkers(answer: string): number {
    let count = 0;
    const re = new RegExp(MARKER_COUNT_RE.source, 'g');
    while (re.exec(answer) !== null) count += 1;
    return count;
}

/**
 * Replace every `[claim:N]` in `answer` with ` *(LABEL)*`, where LABEL
 * is derived from the citation at the Nth marker-position slot in
 * `citations`. Orphan markers (no slot at index N) are stripped
 * silently along with their preceding whitespace.
 */
export function replaceClaimMarkersWithLabels(
    answer: string,
    citations: ReadonlyArray<Citation>,
): string {
    // Determine which subset of citations[] are marker-positioned. The
    // supervisor's wiring puts pre-existing draft.citations at the
    // head of the array and appends one entry per marker after; so the
    // tail of length=markerCount is what we index by N.
    const markerCount = countMarkers(answer);
    if (markerCount === 0) return answer;
    const startIdx = Math.max(0, citations.length - markerCount);
    const markerCites = citations.slice(startIdx);

    return answer.replace(MARKER_RE, (_match, idxStr: string) => {
        const idx = parseInt(idxStr, 10);
        if (!Number.isFinite(idx) || idx <= 0) return '';
        const cite = markerCites[idx - 1];
        if (!cite) return '';
        return ` *(${labelForCitation(cite)})*`;
    });
}
