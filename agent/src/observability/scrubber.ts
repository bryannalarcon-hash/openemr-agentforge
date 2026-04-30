/**
 * PHI scrubber for span attributes. Maintains an allowlist of safe keys and
 * drops any key whose name matches a PHI pattern. Recursively processes
 * nested objects and arrays so raw FHIR JSON is never forwarded to Langfuse.
 *
 * Allowlist (safe to include in spans):
 *   patientId, userId, siteId, appointmentId, route, model, tokensUsed,
 *   costUsd, durationMs, cacheLayer, toolName, status, cacheHit,
 *   claimClass, verificationPass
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
 * A key is safe only when it appears in SAFE_KEYS *and* does not match
 * PHI_KEY_PATTERN. The double-gate exists so that a future field like
 * "messageId" (which contains "message") is never accidentally passed
 * through even if someone adds it to the allowlist without reviewing
 * the regex implications.
 */
export function isSafeKey(key: string): boolean {
  if (PHI_KEY_PATTERN.test(key)) return false;
  return SAFE_KEYS.has(key);
}

/**
 * Scrubs a single value from span attributes.
 * - Primitive scalars (string, number, boolean, null, undefined) are returned as-is.
 * - Arrays: recursively scrub each element.
 * - Objects: drop PHI keys, recursively scrub surviving values.
 *
 * Note: this function is called only when a key has already been determined
 * safe. Nested object values are recursively scrubbed so that a safe
 * top-level key cannot smuggle a nested PHI object.
 */
function scrubValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item));
  }

  // Object — recursively filter keys
  const obj = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isSafeKey(k)) {
      result[k] = scrubValue(v);
    }
  }
  return result;
}

/**
 * Scrubs a flat record of span attributes. Returns a new object containing
 * only safe keys with their values recursively scrubbed.
 */
export function scrubAttrs(
  attrs: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (isSafeKey(key)) {
      result[key] = scrubValue(value);
    }
  }
  return result;
}

/**
 * Scrubs an arbitrary value intended for a Langfuse generation's input or
 * output field. Unlike scrubAttrs (which handles a flat key→value record),
 * this scrubs any nested structure at the top level.
 */
export function scrubPayload(value: unknown): unknown {
  return scrubValue(value);
}
