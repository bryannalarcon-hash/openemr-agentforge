<?php

/**
 * Q7 tier-2 — pending_extraction lookup endpoint.
 *
 * Lets the agent (chat-time intake_extractor) read the cached
 * extraction_json for a previously-accepted document by document_id.
 * This is the "OpenEMR accepted_db rows" rung of the three-tier
 * extraction cache:
 *
 *   1. Redis session-scoped (`extraction:conv:{cid}:{did}`) → tier='session'
 *   2. **THIS endpoint** — `pending_extraction.extraction_json` joined by
 *      document_id where `status='accepted_db'` → tier='db'
 *   3. VLM cold path (FHIR DocumentReference + Binary + re-extract) → tier='vlm'
 *
 * Why a separate endpoint (rather than reusing /extract or a FHIR resource):
 *   - The pending_extraction table holds the bbox + quote + per-field
 *     citation triples produced by the VLM at upload time. accept_db
 *     persists the FHIR / patient_data / lists side-effects but does NOT
 *     reconstruct the same JSON shape from those derived rows.
 *   - FHIR has no first-class concept of "the LLM's structured extraction
 *     JSON". DocumentReference returns the source bytes, not the parsed
 *     extraction.
 *   - We DELIBERATELY only return rows with status='accepted_db'. Denied
 *     or still-pending rows must NOT surface as authoritative chart data
 *     (the clinician explicitly rejected them, or hasn't reviewed yet).
 *     The agent's intake_extractor falls through to the VLM cold path
 *     (tier 3) for those.
 *
 * Auth: HMAC-JWT signed with AGENT_HMAC_SECRET (the same secret used in
 * the OpenEMR → agent direction by `agent_bridge.php`). The reverse
 * direction here uses iss='agent', aud='openemr', sub='system'. We match
 * agent's `buildHmacJwtValidator` shape so the trust model is uniform.
 *
 * Request:
 *   GET ?document_id=<int|uuid>
 *   Headers: Authorization: Bearer <jwt>
 *
 * Response:
 *   200 { status:'ok', doc_type:<string>, extraction_json:<object> }
 *   404 { status:'not_found' }      — no accepted_db row for this doc id
 *   400 { status:'error', error:'invalid_input' }
 *   401 { status:'error', error:'unauthenticated' }
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

ob_start();

register_shutdown_function(function (): void {
    $err = error_get_last();
    if ($err !== null && in_array($err['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR], true)) {
        while (ob_get_level() > 0) {
            ob_end_clean();
        }
        if (!headers_sent()) {
            header('content-type: application/json; charset=utf-8');
            http_response_code(500);
        }
        echo json_encode(['status' => 'error', 'error' => 'fatal']);
    }
});

require_once __DIR__ . '/agent_bridge.php';

function w2_lookup_respond(int $status, array $body): void
{
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    if (!headers_sent()) {
        header('content-type: application/json; charset=utf-8');
        http_response_code($status);
    }
    echo json_encode($body);
    exit;
}

/** Base64url decode (RFC 7515) — pad to a multiple of 4 + flip char set. */
function w2_lookup_b64url_decode(string $s): string
{
    $s = strtr($s, '-_', '+/');
    $pad = strlen($s) % 4;
    if ($pad > 0) {
        $s .= str_repeat('=', 4 - $pad);
    }
    $decoded = base64_decode($s, true);
    return $decoded === false ? '' : $decoded;
}

/**
 * Validate an HMAC-SHA256 JWT minted by the agent for the OpenEMR
 * direction. Mirrors `buildHmacJwtValidator` on the agent side
 * (agent/src/main.ts) but with the iss/aud roles swapped.
 *
 * @return array{ok: true, sub: string} | array{ok: false, reason: string}
 */
function w2_lookup_validate_agent_jwt(string $bearer, string $secret): array
{
    if ($secret === '' || $bearer === '') {
        return ['ok' => false, 'reason' => 'no_secret_or_token'];
    }
    $parts = explode('.', $bearer);
    if (count($parts) !== 3) {
        return ['ok' => false, 'reason' => 'malformed'];
    }
    [$h, $p, $sig] = $parts;
    $signingInput = $h . '.' . $p;
    $expectedSig = hash_hmac('sha256', $signingInput, $secret, true);
    $providedSig = w2_lookup_b64url_decode($sig);
    if (strlen($providedSig) !== strlen($expectedSig)
        || !hash_equals($expectedSig, $providedSig)) {
        return ['ok' => false, 'reason' => 'sig_mismatch'];
    }
    $payloadJson = w2_lookup_b64url_decode($p);
    if ($payloadJson === '') {
        return ['ok' => false, 'reason' => 'payload_undecodable'];
    }
    $payload = json_decode($payloadJson, true);
    if (!is_array($payload)) {
        return ['ok' => false, 'reason' => 'payload_not_object'];
    }
    if (($payload['iss'] ?? null) !== 'agent') {
        return ['ok' => false, 'reason' => 'iss_mismatch'];
    }
    if (($payload['aud'] ?? null) !== 'openemr') {
        return ['ok' => false, 'reason' => 'aud_mismatch'];
    }
    $exp = isset($payload['exp']) ? (int) $payload['exp'] : 0;
    if ($exp === 0 || $exp < time()) {
        return ['ok' => false, 'reason' => 'expired'];
    }
    $sub = isset($payload['sub']) ? (string) $payload['sub'] : '';
    if ($sub === '') {
        return ['ok' => false, 'reason' => 'no_sub'];
    }
    return ['ok' => true, 'sub' => $sub];
}

require_once __DIR__ . '/../../../../globals.php';

try {
    $env = w2_agent_load_env();
    $secret = (string) ($env['hmac_secret'] ?? '');
    if ($secret === '') {
        // No secret configured — fail closed. The agent treats this as
        // a tier-2 miss and falls through to the VLM cold path.
        w2_lookup_respond(401, ['status' => 'error', 'error' => 'unauthenticated']);
    }

    // Bearer extraction. PHP folds "Authorization" to either
    // HTTP_AUTHORIZATION (typical) or REDIRECT_HTTP_AUTHORIZATION
    // (some Apache configs); honor both.
    $authHeader = $_SERVER['HTTP_AUTHORIZATION']
        ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION']
        ?? '';
    if (!str_starts_with((string) $authHeader, 'Bearer ')) {
        w2_lookup_respond(401, ['status' => 'error', 'error' => 'unauthenticated']);
    }
    $bearer = substr((string) $authHeader, 7);
    $auth = w2_lookup_validate_agent_jwt($bearer, $secret);
    if (!$auth['ok']) {
        w2_lookup_respond(401, ['status' => 'error', 'error' => 'unauthenticated']);
    }

    $documentId = isset($_GET['document_id']) ? trim((string) $_GET['document_id']) : '';
    if ($documentId === '' || strlen($documentId) > 64) {
        w2_lookup_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
    }

    // Look up the most-recent accepted_db extraction for this doc id.
    // pending_extraction.document_id is varchar — accept either the
    // numeric `documents.id` (legacy) or a FHIR-shaped uuid. The latest
    // row wins so re-uploads of the same doc surface the most recent
    // extraction.
    $row = sqlQueryNoLog(
        "SELECT doc_type, extraction_json "
        . "FROM pending_extraction "
        . "WHERE document_id = ? AND status = 'accepted_db' "
        . "ORDER BY id DESC LIMIT 1",
        [$documentId],
    );
    if (!is_array($row) || empty($row['extraction_json'])) {
        w2_lookup_respond(404, ['status' => 'not_found']);
    }

    $extraction = json_decode((string) $row['extraction_json'], true);
    if (!is_array($extraction)) {
        // Stored JSON malformed — treat as a miss so the agent falls
        // through to the VLM cold path rather than 500'ing the chat turn.
        w2_lookup_respond(404, ['status' => 'not_found']);
    }

    w2_lookup_respond(200, [
        'status' => 'ok',
        'doc_type' => (string) $row['doc_type'],
        'extraction_json' => $extraction,
    ]);
} catch (Throwable $t) {
    error_log('pending_extraction_lookup: ' . $t->getMessage());
    w2_lookup_respond(500, ['status' => 'error', 'error' => 'internal']);
}
