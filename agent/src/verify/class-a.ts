/**
 * Class-A verification — direct field equality. Re-fetches the cited
 * resource via `FhirClient.fetchResource(resourceType, resourceId, userToken)`
 * (USER token, NOT system — verification audit-trail correctness, PRD §6 S6
 * acceptance #8), reads the named `field` via a small dotted-path parser, and
 * compares to the citation `value` (encoded inside `claim` for MVP).
 *
 * Normalization rules: trim, case-fold, collapse whitespace, and apply a
 * relative numeric tolerance (1e-6) when both sides parse as numbers.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { ClaimVerification } from '../types/verify.ts';

const NUMERIC_TOLERANCE = 1e-6;

/**
 * Walk a dotted path into a JSON-shaped object.
 *
 * Supports plain field access (`valueQuantity.value`) and array indexing
 * (`dosageInstruction.0.doseAndRate.0.doseQuantity.value`). Returns
 * `undefined` if any segment is missing rather than throwing — the caller
 * decides whether absence is a hard failure or a "cannot verify".
 */
export function readPath(resource: unknown, path: string): unknown {
  if (resource === null || resource === undefined || path.length === 0) return undefined;
  const segments = path.split('.');
  let cursor: unknown = resource;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined) return undefined;
    if (Array.isArray(cursor)) {
      const idx = Number.parseInt(segment, 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
      continue;
    }
    if (typeof cursor !== 'object') return undefined;
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function normalizeString(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function toComparable(value: unknown): { kind: 'number'; value: number } | { kind: 'string'; value: string } | { kind: 'absent' } {
  if (value === null || value === undefined) return { kind: 'absent' };
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'absent' };
  }
  if (typeof value === 'boolean') return { kind: 'string', value: value ? 'true' : 'false' };
  if (typeof value === 'string') {
    const trimmed = value.trim();
    // Allow numeric strings to compare numerically to native numbers.
    if (trimmed.length > 0 && !Number.isNaN(Number(trimmed))) {
      return { kind: 'number', value: Number(trimmed) };
    }
    return { kind: 'string', value: normalizeString(trimmed) };
  }
  // Object / array fall back to JSON-string comparison so callers can still
  // assert structural equality if they choose, but normally a Citation aiming
  // at a complex sub-tree should prefer Class B.
  try {
    return { kind: 'string', value: normalizeString(JSON.stringify(value)) };
  } catch {
    return { kind: 'absent' };
  }
}

/**
 * Compare two values per the Class-A rules.
 *
 * - both numeric → relative tolerance 1e-6 (or absolute when expected ≈ 0)
 * - else → normalized string equality (case-fold, collapse whitespace)
 */
export function compareValues(actual: unknown, expected: unknown): boolean {
  const a = toComparable(actual);
  const e = toComparable(expected);
  if (a.kind === 'absent' || e.kind === 'absent') return false;
  if (a.kind === 'number' && e.kind === 'number') {
    const diff = Math.abs(a.value - e.value);
    if (diff <= NUMERIC_TOLERANCE) return true;
    const denom = Math.max(Math.abs(a.value), Math.abs(e.value));
    if (denom === 0) return diff <= NUMERIC_TOLERANCE;
    return diff / denom <= NUMERIC_TOLERANCE;
  }
  // Cross-type compare: stringify the number for comparison.
  const aStr = a.kind === 'number' ? normalizeString(String(a.value)) : a.value;
  const eStr = e.kind === 'number' ? normalizeString(String(e.value)) : e.value;
  return aStr === eStr;
}

/**
 * Citation `claim` shape for Class A: free-form prose that ends with the
 * expected value after `=` or `:`. We accept either, plus a bare value if no
 * separator is present. Examples (all valid):
 *
 *   - "valueQuantity.value = 7.4"
 *   - "Dr. Anand"
 *   - "active"
 */
export function extractExpectedValue(claim: string): string {
  const eq = claim.lastIndexOf('=');
  const colon = claim.lastIndexOf(':');
  const cut = Math.max(eq, colon);
  if (cut < 0) return claim.trim();
  return claim.slice(cut + 1).trim();
}

export interface ClassAVerifyArgs {
  readonly citation: Citation;
  readonly fhir: FhirClient;
  readonly userToken: string;
}

export async function verifyClassA(args: ClassAVerifyArgs): Promise<ClaimVerification> {
  const { citation, fhir, userToken } = args;
  const base: ClaimVerification = {
    citation,
    class: 'class-a-direct',
    pass: false,
  };

  if (citation.field === undefined || citation.field.length === 0) {
    return {
      ...base,
      reason: 'class-a requires citation.field to be set',
    };
  }

  let resource: unknown;
  try {
    resource = await fhir.fetchResource(citation.resourceType, citation.resourceId, userToken);
  } catch (err) {
    return {
      ...base,
      reason: 'fetch_failed',
      evidence: { error: err instanceof Error ? err.message : String(err) },
    };
  }

  const actual = readPath(resource, citation.field);
  const expected = extractExpectedValue(citation.claim);
  const match = compareValues(actual, expected);

  return {
    citation,
    class: 'class-a-direct',
    pass: match,
    ...(match ? {} : { reason: 'field_mismatch' }),
    evidence: { field: citation.field, actual, expected },
  };
}
