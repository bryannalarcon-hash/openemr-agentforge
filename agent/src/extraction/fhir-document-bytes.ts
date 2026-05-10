/**
 * FHIR-backed DocumentBytesResolver.
 *
 * Fetches the raw bytes of an OpenEMR document via the FHIR API:
 *   1. GET DocumentReference/{id}              — find content[].attachment.url
 *   2. GET <attachment.url> (or use .data)     — the Binary endpoint that
 *                                                streams the bytes (or
 *                                                inline base64 when present).
 *
 * Used by `intake_extractor` to feed the VLM cold path (Q7). The chat-time
 * tool needs a way to recover document content when the Redis snapshot has
 * expired or was never written (e.g., user clicked Deny, then asked about
 * the document later). FHIR is the right surface because the agent already
 * has `system/DocumentReference.read` + `system/Binary.read` scope and
 * speaks FHIR for every other read.
 *
 * @package   AgentForge
 */

import type { DocumentBytesResolver } from './types.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import { UpstreamError } from '../types/errors.ts';

/** Minimal FHIR DocumentReference shape we read. We only need the first
 *  content entry's attachment URL or inline data + contentType — anything
 *  else (status, type, category, context) is metadata the cold path doesn't
 *  consume. */
interface DocumentReferenceShape {
    readonly resourceType?: string;
    readonly content?: ReadonlyArray<{
        readonly attachment?: {
            readonly url?: string;
            readonly data?: string;
            readonly contentType?: string;
        };
    }>;
}

/** Minimal FHIR Binary shape. R4 spec: contentType + data (base64). */
interface BinaryShape {
    readonly resourceType?: string;
    readonly contentType?: string;
    readonly data?: string;
}

export interface BuildFhirDocumentBytesResolverDeps {
    readonly fhir: FhirClient;
    /** Optional override for tests. Defaults to globalThis.fetch. Used only
     *  to GET the Binary attachment URL when it's an absolute URL outside
     *  the FhirClient's path prefix. */
    readonly fetchImpl?: typeof fetch;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
    return new Uint8Array(Buffer.from(b64, 'base64'));
}

/** Strip a trailing path component to extract a Binary id from an
 *  absolute attachment URL like ".../fhir/Binary/{uuid}". Returns null
 *  when the URL doesn't match. Lets us stay inside FhirClient (with its
 *  retry / read-only / token enforcement) for in-API fetches. */
function binaryIdFromUrl(url: string): string | null {
    const match = /\/Binary\/([^/?#]+)$/.exec(url);
    return match ? (match[1] ?? null) : null;
}

export function buildFhirDocumentBytesResolver(
    deps: BuildFhirDocumentBytesResolverDeps,
): DocumentBytesResolver {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    return {
        async resolve(args) {
            const { documentId, token } = args;
            const docRef = await deps.fhir.fetchResource<DocumentReferenceShape>(
                'DocumentReference',
                documentId,
                token,
            );
            const first = docRef.content?.[0]?.attachment;
            if (!first) {
                throw new UpstreamError(`DocumentReference/${documentId}: no content[].attachment`);
            }

            // Inline data path. Some clinical-notes-shaped resources embed
            // the raw text/base64 directly in attachment.data; honor it
            // when present so we skip a second round-trip.
            if (typeof first.data === 'string' && first.data.length > 0) {
                return {
                    bytes: decodeBase64ToBytes(first.data),
                    ...(typeof first.contentType === 'string' ? { mimeType: first.contentType } : {}),
                };
            }

            const attachmentUrl = first.url;
            if (typeof attachmentUrl !== 'string' || attachmentUrl.length === 0) {
                throw new UpstreamError(
                    `DocumentReference/${documentId}: attachment has neither data nor url`,
                );
            }

            // In-API path: when the URL points back at /fhir/Binary/{id} we
            // route through FhirClient so the read inherits the same
            // base URL, retry policy, and read-only-method enforcement as
            // every other agent FHIR call.
            const binaryId = binaryIdFromUrl(attachmentUrl);
            if (binaryId !== null) {
                const binary = await deps.fhir.fetchResource<BinaryShape>(
                    'Binary',
                    binaryId,
                    token,
                );
                if (typeof binary.data !== 'string' || binary.data.length === 0) {
                    throw new UpstreamError(
                        `Binary/${binaryId} returned by DocumentReference/${documentId} has no data`,
                    );
                }
                return {
                    bytes: decodeBase64ToBytes(binary.data),
                    ...(typeof binary.contentType === 'string'
                        ? { mimeType: binary.contentType }
                        : (typeof first.contentType === 'string' ? { mimeType: first.contentType } : {})),
                };
            }

            // External-URL fallback. Some servers return absolute URLs that
            // point outside /fhir (e.g., a CDN). Honor with a bare GET +
            // Bearer; this path is exercised rarely and gets no retry —
            // the fetch impl handles its own errors. Body is treated as
            // raw bytes (binary stream), not JSON.
            const res = await fetchImpl(attachmentUrl, {
                method: 'GET',
                headers: { authorization: `Bearer ${token}` },
            });
            if (!res.ok) {
                throw new UpstreamError(
                    `DocumentReference/${documentId} attachment.url HTTP ${res.status}`,
                );
            }
            const buf = new Uint8Array(await res.arrayBuffer());
            const ct = res.headers.get('content-type') ?? first.contentType ?? undefined;
            return { bytes: buf, ...(typeof ct === 'string' ? { mimeType: ct } : {}) };
        },
    };
}
