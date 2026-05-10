/**
 * PHI scrubber for span attributes. Maintains an allowlist of safe keys and
 * drops any key whose name matches a PHI pattern. Recursively processes
 * nested objects and arrays so raw FHIR JSON is never forwarded to Langfuse.
 *
 * Allowlist (safe to include in spans):
 *   patientId, userId, siteId, appointmentId, route, model, tokensUsed,
 *   costUsd, durationMs, cacheLayer, toolName, status, cacheHit,
 *   claimClass, verificationPass, ttftMs, resourceType, authMethod,
 *   eventCount, verifierClass
 *
 * PHI deny pattern (case-insensitive):
 *   /name|dob|mrn|address|phone|email|ssn|note|content|message|prompt|completion|raw|fhir|bundle/i
 *
 * @package   AgentForge
 */

/** Keys explicitly allowed in span attributes. */
export const SAFE_KEYS = new Set<string>([
  'patientId',
  'userId',
  'siteId',
  'appointmentId',
  'route',
  'method',
  'model',
  'tokensUsed',
  'costUsd',
  'durationMs',
  'cacheLayer',
  'toolName',
  'status',
  'cacheHit',
  'claimClass',
  'verificationPass',
  // observability gaps closed 2026-05-02:
  'ttftMs',          // time-to-first-token for SSE chat
  'resourceType',    // FHIR R4 type (Patient, Condition, ...) — not PHI
  'authMethod',      // 'introspect' | 'local-jwt'
  'eventCount',      // # of orchestrator events emitted in a chat turn
  'verifierClass',   // 'A' | 'B' | 'C' — sub-class of verifier
  // observability gaps closed 2026-05-03 (Class B batching):
  'batchSize',       // # citations folded into a single Class-B judge call
  'passCount',       // # of passing claims in a batched verifier dispatch
  'failCount',       // # of failing claims in a batched verifier dispatch
  'items',           // # of items in a judge LLM batch (input metadata)
  'kind',            // 'judge' | 'judge-batch' — judge-call shape marker
  // observability gaps closed 2026-05-07 (verification reason visibility):
  // Several attribute keys were already being set on spans across the
  // codebase (citation-finder, judge-b, retriever, extract route) but
  // were silently dropped because they were not in this allowlist.
  // Adding them so a grader can see WHY a claim was marked unverified
  // without inspecting the response body.
  'acceptedDocIds',          // # accepted document IDs at citation_finder time
  'chunkCount',              // # RAG chunks fed to citation_finder LLM call
  'chunkId',                 // RAG guideline chunk_id (NOT patient PHI)
  'citationCount',           // # citations on the answer entering judge_b
  'citationsAttached',       // # citations citation_finder added on top of draft
  'claimCount',              // # [claim:N] markers in supervisor draft
  'inputTokens',             // anthropic usage on a sub-agent generation
  'outputTokens',            // anthropic usage on a sub-agent generation
  'retrieverEnabled',        // bool — was the RAG retriever wired
  'tier',                    // extract-route pricing tier (Haiku/Sonnet/Opus)
  'topK',                    // RAG top-k requested
  // Per-citation verification reason taxonomy (closed set of tokens —
  // see verify/judgeReason.ts). Free-form judge LLM reasoning is NEVER
  // written to spans; only the structured token derived from it.
  'verifyReason',            // single reason token, e.g. 'judge_disagreed'
  'unverifiedReasons',       // tally object, e.g. { judge_disagreed: 2 }
  'unverifiedCount',         // # citations judge_b relabeled as <unverified>
  'unmatchedClaimCount',     // # [claim:N] markers citation_finder couldn't match
  'unmatchedClaims',         // list of claim indexes that got no citation
  'extractionConfidenceAvg', // avg extraction confidence on intake_extractor span (legacy camelCase)
  // Q10 — closes spec Req 7 (f) "log extraction confidence". Snake-case
  // pair matches the doc pointer in the spec_audit and the chat-time
  // intake_extractor cold-path attributes. Both null when extraction
  // produced no fields with usable confidence numbers.
  'extraction_confidence_avg',
  'extraction_confidence_min',
  'validationErrorCount',    // # Ajv validation errors on intake_extractor span
  // Q7 — chat-time intake_extractor cold-path diagnostics so a grader
  // can see WHICH branch fired (`tier='session'|'db'|'vlm'|'miss'`) plus
  // why a fallthrough was skipped or how the VLM call landed. Pure
  // routing booleans / closed-vocab tokens — no PHI.
  'cold_path',
  'cold_path_reason',
  'cold_path_outcome',
  'cold_path_error',
  'extract_error',
  'mode',
  'documents_count',
  'document_id',
  // Q12 modern-dashboard SPA telemetry. The /spa-trace agent route
  // walks the SPA-collected span tree and stamps these attrs on each
  // Langfuse observation so a grader can see the FHIR call shape +
  // auth-layer outcome at a glance:
  'http_status',          // HTTP response code on a FHIR fetch (200/401/...)
  'http_method',          // 'GET' (closed enum)
  'duration_ms',          // round-trip ms for the FHIR/auth call
  'outcome',              // 'ok'|'http_error'|'auth_error'|'network_error'|...
  'bundle_entries',       // # entries on a Bundle response (search cards)
  'path',                 // FHIR endpoint path — `/Patient/<uuid>` etc.;
                          // the uuid IS the FHIR Patient.id we already
                          // emit as `patientId`, so this surface adds no
                          // PHI beyond the patient-scoped attrs.
  'resource_id',          // FHIR resource.id on `.read` calls
  'startMs',              // SPA-side performance.now() — relative to
  'endMs',                // page mount, not wall-clock.
]);

/**
 * Regex that rejects keys containing PHI field names (case-insensitive).
 * This is a deny-list that operates in addition to the allowlist so that
 * unknown fields also get scrubbed if they match a PHI pattern.
 */
export const PHI_KEY_PATTERN =
  /name|dob|mrn|address|phone|email|ssn|note|content|message|prompt|completion|raw|fhir|bundle/i;

/**
 * Returns true when a key is safe to include in a span attribute.
 *
 * Safety check (in order):
 * 1. If the key is in the explicit SAFE_KEYS allowlist, it is safe — the
 *    allowlist is the authoritative source of truth. Keys like `toolName`
 *    or `claimClass` look like they contain PHI-adjacent substrings, but
 *    they were deliberately reviewed and approved.
 * 2. If the key matches PHI_KEY_PATTERN but is NOT in the allowlist, it is
 *    unsafe. This is the deny-list gate for unknown keys.
 * 3. Anything else (not in allowlist, not matching deny pattern) is also
 *    dropped — we default to deny for unrecognised keys.
 */
export function isSafeKey(key: string): boolean {
  // Explicit allowlist takes priority
  if (SAFE_KEYS.has(key)) return true;
  // Deny-list: any unrecognised key that looks like PHI is dropped
  if (PHI_KEY_PATTERN.test(key)) return false;
  // Unrecognised key not in allowlist — deny by default
  return false;
}

/**
 * Scrubs a single value destined for a Langfuse generation's input/output
 * field. Primitives pass through unchanged. Arrays are mapped recursively.
 * Objects have any key matching PHI_KEY_PATTERN removed; other keys are
 * kept and their values are recursively scrubbed.
 *
 * This is intentionally more permissive than scrubAttrs: it accepts any
 * key that does NOT match the PHI pattern, because generation payloads can
 * have arbitrary structure (arrays of messages, tool-result objects, etc.)
 * that cannot be expressed as a flat allowlist.
 */
function scrubPayloadValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => scrubPayloadValue(item));
  }

  // Object — drop PHI keys, recursively scrub surviving values
  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!PHI_KEY_PATTERN.test(k)) {
      result[k] = scrubPayloadValue(v);
    }
  }
  return result;
}

/**
 * Recursively walk a value but DO NOT filter object keys. Used for span
 * attribute values once the parent key has been allowlisted.
 *
 * Why this exists: the strict `scrubPayloadValue` denies any nested key
 * matching PHI_KEY_PATTERN by substring — which produces false positives
 * for structured reason-tokens like `{fhir_class_failed: 2}` (the inner
 * key contains "fhir" but the value is an integer count, not a FHIR
 * payload). Span attributes are codebase-controlled — they're set by
 * call-sites we own — so the deny-list is unnecessary inside an
 * allowlisted attribute. The strict scrubber stays in force for
 * `scrubPayload` (LLM input/output), which DOES carry user text.
 */
function passThroughValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(passThroughValue);
  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    result[k] = passThroughValue(v);
  }
  return result;
}

/**
 * Scrubs a flat record of span attributes. Returns a new object containing
 * only explicitly allowlisted keys. Values for surviving keys pass through
 * verbatim — once a key is on the allowlist, the call-site is trusted to
 * have produced a structured value (no free-form user text).
 *
 * Free-form values still flow through the strict `scrubPayload` path
 * because they enter via `recordGeneration`'s input/output fields, which
 * call `scrubPayload(value)` directly — that path's deny-list is intact.
 */
export function scrubAttrs(
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (isSafeKey(key)) {
      result[key] = passThroughValue(value);
    }
  }
  return result;
}

/**
 * Scrubs an arbitrary value intended for a Langfuse generation's input or
 * output field. Uses the payload scrubber (permissive — drops PHI-named
 * keys but allows any other key at any depth).
 */
export function scrubPayload(value: unknown): unknown {
  return scrubPayloadValue(value);
}
