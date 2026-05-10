/**
 * HTTP-backed ExtractionDbStore — Q7 tier-2 lookup against OpenEMR's
 * `pending_extraction` table via the OEM module's
 * `pending_extraction_lookup.php` endpoint.
 *
 * Auth: HMAC-JWT minted with AGENT_HMAC_SECRET, iss='agent',
 * aud='openemr', sub='system'. Mirrors the agent_bridge.php direction
 * with iss/aud swapped — the PHP endpoint validates with the same
 * secret using `w2_lookup_validate_agent_jwt`.
 *
 * The endpoint only returns rows whose status='accepted_db' so denied
 * or still-pending extractions are never returned (they must fall
 * through to the VLM cold path so the clinician's decision is honored).
 *
 * @package   AgentForge
 */

import { createHmac } from 'node:crypto';

import type { ExtractionDbStore, ExtractionResult } from './types.ts';
import type { ExtractionDocType } from '../schemas/extraction.ts';
import { EXTRACTION_DOC_TYPES } from '../schemas/extraction.ts';

export interface BuildHttpExtractionDbStoreDeps {
    /**
     * OpenEMR base URL — `panel.js`'s API root, e.g.,
     * `https://localhost:9300/interface/modules/custom_modules/oe-module-clinical-copilot/public`.
     * Trailing slash optional.
     */
    readonly endpointBaseUrl: string;
    /** Same secret the OpenEMR PHP module reads from
     *  /etc/agentforge/copilot.env. Required — no secret means no auth. */
    readonly hmacSecret: string;
    /** Override fetch for tests. */
    readonly fetchImpl?: typeof fetch;
    /** Override clock for deterministic JWT exp in tests. */
    readonly now?: () => number;
    /**
     * JWT lifetime in seconds. Default 60s — these calls are
     * synchronous from inside a chat turn so the token never lingers.
     */
    readonly jwtLifetimeSec?: number;
    /** Per-request timeout. Default 5_000 ms. */
    readonly timeoutMs?: number;
}

interface LookupResponse {
    readonly status?: string;
    readonly doc_type?: string;
    readonly extraction_json?: unknown;
}

function isExtractionDocType(value: string): value is ExtractionDocType {
    return (EXTRACTION_DOC_TYPES as readonly string[]).includes(value);
}

function b64url(bytes: Buffer): string {
    return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Mint an HMAC-SHA256-signed JWT in the agent→openemr direction. */
function mintAgentJwt(args: {
    secret: string;
    nowSec: number;
    expSec: number;
}): string {
    const header = JSON.stringify({ alg: 'HS256', typ: 'JWT' });
    const payload = JSON.stringify({
        iss: 'agent',
        aud: 'openemr',
        sub: 'system',
        iat: args.nowSec,
        exp: args.expSec,
    });
    const signingInput = b64url(Buffer.from(header, 'utf8')) + '.' + b64url(Buffer.from(payload, 'utf8'));
    const sig = createHmac('sha256', args.secret).update(signingInput).digest();
    return signingInput + '.' + b64url(sig);
}

export function buildHttpExtractionDbStore(deps: BuildHttpExtractionDbStoreDeps): ExtractionDbStore {
    const fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    const now = deps.now ?? (() => Date.now());
    const jwtLifetimeSec = deps.jwtLifetimeSec ?? 60;
    const timeoutMs = deps.timeoutMs ?? 5_000;
    const base = deps.endpointBaseUrl.replace(/\/+$/, '');
    const url = `${base}/pending_extraction_lookup.php`;

    return {
        async get({ documentId }) {
            if (deps.hmacSecret === '' || documentId === '') return null;

            const nowSec = Math.floor(now() / 1000);
            const jwt = mintAgentJwt({
                secret: deps.hmacSecret,
                nowSec,
                expSec: nowSec + jwtLifetimeSec,
            });

            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), timeoutMs);
            try {
                const res = await fetchImpl(`${url}?document_id=${encodeURIComponent(documentId)}`, {
                    method: 'GET',
                    headers: {
                        authorization: `Bearer ${jwt}`,
                        accept: 'application/json',
                    },
                    signal: ctrl.signal,
                });
                if (res.status === 404 || res.status === 401) return null;
                if (!res.ok) return null;
                const body = (await res.json()) as LookupResponse;
                if (body.status !== 'ok') return null;
                if (typeof body.doc_type !== 'string' || !isExtractionDocType(body.doc_type)) return null;
                if (typeof body.extraction_json !== 'object' || body.extraction_json === null) return null;
                const result: ExtractionResult = {
                    docType: body.doc_type,
                    documentId,
                    data: body.extraction_json,
                    humanReviewed: true, // accept_db only fires after review
                    tier: 'db',
                };
                return result;
            } catch {
                // Network / parse / timeout — silently fall through to
                // tier 3. The chat turn must remain robust to OpenEMR
                // being slow or unreachable.
                return null;
            } finally {
                clearTimeout(timer);
            }
        },
    };
}
