/**
 * file_path → DocumentReference id resolver.
 *
 * The PHP module saves an uploaded file via `library/documents.php`
 * `addNewDocument()` and returns the on-disk path. The agent receives
 * (patient_id, file_path, doc_type) per the spec-verbatim
 * `attach_and_extract` signature; before extraction we resolve the path
 * back to the OpenEMR-issued DocumentReference id so the citation chain
 * is stable across all three persistence states.
 *
 * The resolver caches per-trace (intra-request memo): if `attach_and_extract`
 * is called twice for the same path during a single request, the
 * resolution + DB read happens once.
 *
 * Implementations:
 *   - InMemoryDocumentResolver: tests + dev. Caller seeds path → id.
 *   - HttpDocumentResolver: calls back into the OpenEMR FHIR endpoint
 *     `DocumentReference?content-attachment-url=file://<path>` (production).
 *     Wired up in main.ts at boot; this module exposes only the interface
 *     and the in-memory variant.
 *
 * @package   AgentForge
 */

import type { DocumentResolver } from './types.ts';

export class InMemoryDocumentResolver implements DocumentResolver {
    private readonly seed: ReadonlyMap<string, string>;

    constructor(seed: Iterable<readonly [string, string]>) {
        this.seed = new Map(seed);
    }

    async resolve(filePath: string): Promise<{ documentId: string }> {
        const id = this.seed.get(filePath);
        if (!id) {
            throw new Error(`document_resolver: no DocumentReference for path ${filePath}`);
        }
        return { documentId: id };
    }
}

/**
 * Wraps any DocumentResolver with a single-resolve memo. Construct one
 * per request so the cache lifetime matches the request lifetime.
 */
export function memoizingResolver(inner: DocumentResolver): DocumentResolver {
    const memo = new Map<string, Promise<{ documentId: string }>>();
    return {
        resolve(filePath: string) {
            const cached = memo.get(filePath);
            if (cached) {
                return cached;
            }
            const p = inner.resolve(filePath);
            memo.set(filePath, p);
            return p;
        },
    };
}
