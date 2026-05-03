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
 * Scrubs a flat record of span attributes. Returns a new object containing
 * only explicitly allowlisted keys. Values for surviving keys are passed
 * through scrubPayloadValue so that nested PHI cannot be smuggled inside a
 * safe-named top-level key.
 */
export function scrubAttrs(
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (isSafeKey(key)) {
      result[key] = scrubPayloadValue(value);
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
