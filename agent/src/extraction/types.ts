/**
 * Shared types for the W2 extraction module.
 *
 * @package   AgentForge
 */

import type { ExtractionDocType } from '../schemas/extraction.ts';

/** A normalized extraction result returned by the VLM and persisted to
 *  Redis (Accept-for-Conversation) or to OpenEMR services (Accept-to-DB). */
export interface ExtractionResult {
    docType: ExtractionDocType;
    documentId: string;
    /** Schema-validated extraction JSON (lab_pdf | intake_form | medication_list). */
    data: unknown;
    /** Whether a human reviewed (and possibly edited) the extraction. */
    humanReviewed: boolean;
    /** Indicates which cache tier produced the result (for trace attribution). */
    tier: ExtractionTier;
}

/** Three-tier extraction cache attribution for inspectable supervisor routing. */
export type ExtractionTier = 'session' | 'db' | 'vlm';

/** Minimal Anthropic-vision-call abstraction. The real implementation
 *  wraps `@anthropic-ai/sdk` with a vision system prompt; the test
 *  implementation returns a canned result. Keeps unit tests free of any
 *  network dependency and any real LLM cost. */
export interface VlmClient {
    extract(args: {
        docType: ExtractionDocType;
        documentId: string;
        /** Pre-rendered page images (PNG bytes) for the VLM. */
        pageImages: ReadonlyArray<Uint8Array>;
        /** Render hint passed to the prompt (e.g., 'lab report'). */
        renderHint?: string;
        /** Wall-clock timeout for the VLM call. */
        timeoutMs: number;
    }): Promise<{ rawJson: unknown; tokensIn: number; tokensOut: number }>;
}

/** Resolves a file path to a stable OpenEMR DocumentReference id. The
 *  PHP module persists the file via `library/documents.php` `addNewDocument()`
 *  before calling /extract; the resolver maps the on-disk path back to the
 *  freshly-issued DocumentReference id so the citation chain stays stable. */
export interface DocumentResolver {
    resolve(filePath: string): Promise<{ documentId: string }>;
}

/** Conversation-scoped extraction store (Redis-backed). Used by
 *  Accept-for-Conversation uploads. TTL set per CONV_EXTRACTION_TTL_SEC. */
export interface ExtractionSessionStore {
    get(args: { conversationId: string; documentId: string }): Promise<ExtractionResult | null>;
    put(args: { conversationId: string; documentId: string; result: ExtractionResult }): Promise<void>;
    clearConversation(args: { conversationId: string }): Promise<void>;
}

/** Cold-path adapter that fetches the raw bytes of a stored OpenEMR document.
 *  Used by intake_extractor when both the Redis tier-1 cache and the tier-2
 *  DB cache miss — the agent re-runs the VLM against these bytes to produce
 *  a fresh tier='vlm' extraction. The production wiring fetches via
 *  FHIR DocumentReference + Binary; tests inject a stub. */
export interface DocumentBytesResolver {
    resolve(args: { documentId: string; token: string }): Promise<{
        bytes: Uint8Array;
        /** MIME type from DocumentReference.content[].attachment.contentType. */
        mimeType?: string;
    }>;
}

/** Tier-2 extraction cache — `pending_extraction.extraction_json` rows
 *  whose status is `accepted_db`. The chat-time intake_extractor consults
 *  this between the Redis miss (tier 1) and the VLM cold path (tier 3).
 *
 *  Returns `null` on any of:
 *    - no row matches the document id
 *    - row exists but status != 'accepted_db' (denied / pending — those
 *      MUST fall through to the VLM cold path; surfacing them would
 *      bypass the clinician's explicit decision)
 *    - infra error talking to the OpenEMR endpoint (caller should still
 *      try tier 3)
 */
export interface ExtractionDbStore {
    get(args: { documentId: string }): Promise<ExtractionResult | null>;
}
