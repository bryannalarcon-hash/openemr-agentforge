<?php

/**
 * Server-to-server bridge between OpenEMR PHP entry points and the
 * AgentForge node service. Used by upload.php (POST /extract on fresh
 * uploads) and review.php (POST /extraction/session on accept_session).
 *
 * Reads the same `/etc/agentforge/copilot.env` that tab.php uses, mints
 * an HMAC-signed JWT identical to tab.php's `mintAgentToken`, and posts
 * JSON via curl. All helpers are name-prefixed `w2_agent_` to avoid
 * collisions with the (very large) OpenEMR global namespace.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

if (defined('W2_AGENT_BRIDGE_LOADED')) {
    return;
}
define('W2_AGENT_BRIDGE_LOADED', true);

/**
 * Load /etc/agentforge/copilot.env into $_ENV. Idempotent — re-reading
 * is harmless. Mirrors the loader in tab.php so upload.php and review.php
 * see the same secrets without depending on tab.php's import.
 *
 * @return array{api_url: string, hmac_secret: string}
 */
function w2_agent_load_env(): array
{
    static $cached = null;
    if (is_array($cached)) {
        return $cached;
    }

    $envFile = '/etc/agentforge/copilot.env';
    if (file_exists($envFile) && is_readable($envFile)) {
        foreach (file($envFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
            $line = trim($line);
            if ($line === '' || str_starts_with($line, '#')) {
                continue;
            }
            if (preg_match('/^([A-Z_]+)=(.*)$/', $line, $m)) {
                $_ENV[$m[1]] = trim($m[2], '"\'');
            }
        }
    }

    // panel.js reads COPILOT_API_URL — it points at "localhost" because
    // the BROWSER runs on the host. Server-side PHP runs inside the
    // OpenEMR docker container, where "localhost" is the container's
    // own loopback (the agent is unreachable). When both COPILOT_API_URL
    // and an INTERNAL override are absent, we fall back to the docker
    // bridge gateway (172.17.0.1:3000), which is how the OpenEMR
    // container reaches services bound to the host's loopback.
    $browserUrl   = (string) ($_ENV['COPILOT_API_URL'] ?? getenv('COPILOT_API_URL') ?: 'http://localhost:3000');
    $internalUrl  = (string) ($_ENV['COPILOT_API_URL_INTERNAL'] ?? getenv('COPILOT_API_URL_INTERNAL') ?: '');
    $apiUrl = $internalUrl !== '' ? $internalUrl : w2_agent_normalize_for_container($browserUrl);
    $hmac   = (string) ($_ENV['AGENT_HMAC_SECRET'] ?? getenv('AGENT_HMAC_SECRET') ?: '');
    $cached = ['api_url' => $apiUrl, 'hmac_secret' => $hmac];
    return $cached;
}

/**
 * Rewrite localhost/127.0.0.1 hosts to the docker bridge gateway when
 * running inside a container. Detected by the presence of /.dockerenv.
 * Outside a container the URL passes through unchanged.
 */
function w2_agent_normalize_for_container(string $url): string
{
    if (!file_exists('/.dockerenv')) {
        return $url;
    }
    $parts = parse_url($url);
    if (!is_array($parts) || empty($parts['host'])) {
        return $url;
    }
    $host = strtolower((string) $parts['host']);
    if ($host !== 'localhost' && $host !== '127.0.0.1') {
        return $url;
    }
    $gateway = w2_agent_default_gateway();
    if ($gateway === '') {
        return $url;
    }
    $scheme = $parts['scheme'] ?? 'http';
    $port   = isset($parts['port']) ? ':' . (int) $parts['port'] : '';
    $path   = $parts['path'] ?? '';
    return $scheme . '://' . $gateway . $port . $path;
}

/**
 * Read the default-gateway IP from /proc/net/route. Returns empty string
 * on parse failure. Linux-only; we already gated on /.dockerenv above.
 */
function w2_agent_default_gateway(): string
{
    $contents = @file_get_contents('/proc/net/route');
    if (!is_string($contents)) {
        return '';
    }
    $lines = preg_split('/\r?\n/', $contents) ?: [];
    foreach ($lines as $line) {
        $cols = preg_split('/\t+/', trim($line)) ?: [];
        if (count($cols) < 3) {
            continue;
        }
        // Columns: Iface Destination Gateway Flags ... Destination
        // 00000000 means default route. Gateway is little-endian hex.
        if ($cols[1] === '00000000' && strlen($cols[2]) === 8) {
            $hex = $cols[2];
            $a = hexdec(substr($hex, 6, 2));
            $b = hexdec(substr($hex, 4, 2));
            $c = hexdec(substr($hex, 2, 2));
            $d = hexdec(substr($hex, 0, 2));
            return sprintf('%d.%d.%d.%d', $a, $b, $c, $d);
        }
    }
    return '';
}

/** Base64url with no padding (RFC 7515). */
function w2_agent_b64url(string $bytes): string
{
    return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}

/**
 * Mint the same HMAC-SHA256-signed JWT shape that tab.php emits. The
 * agent's `buildHmacJwtValidator` accepts iss=openemr / aud=agent / sub
 * matching the user's UUID. We use a 5-minute exp because these calls
 * are synchronous (upload, review-submit) and never linger.
 */
function w2_agent_mint_token(string $secret, string $sub, string $role): string
{
    $headerJson = json_encode(['alg' => 'HS256', 'typ' => 'JWT'], JSON_UNESCAPED_SLASHES);
    $payload = [
        'iss'  => 'openemr',
        'aud'  => 'agent',
        'sub'  => $sub,
        'role' => $role,
        'iat'  => time(),
        'exp'  => time() + 5 * 60,
    ];
    $payloadJson  = json_encode($payload, JSON_UNESCAPED_SLASHES);
    $signingInput = w2_agent_b64url($headerJson) . '.' . w2_agent_b64url($payloadJson);
    $signature    = hash_hmac('sha256', $signingInput, $secret, true);
    return $signingInput . '.' . w2_agent_b64url($signature);
}

/**
 * Resolve the active user's FHIR-shaped UUID via the wrapped session.
 * Falls back to the auth username when the binary uuid is unavailable.
 * Returns empty string when no session user is present (the caller
 * should treat this as "skip the agent call" — agent calls are best-
 * effort augmentation, not load-bearing for the upload itself).
 */
function w2_agent_resolve_user_uuid(): string
{
    $factoryClass = '\\OpenEMR\\Common\\Session\\SessionWrapperFactory';
    $authUserID = 0;
    $authUser = '';
    if (class_exists($factoryClass) && method_exists($factoryClass, 'getInstance')) {
        $factory = $factoryClass::getInstance();
        if (method_exists($factory, 'getActiveSession')) {
            $session = $factory->getActiveSession();
            $authUserID = (int) ($session->get('authUserID') ?? 0);
            $authUser = (string) ($session->get('authUser') ?? '');
        }
    }
    // Fallback to bare $_SESSION on the deployed openemr/openemr:latest
    // image whose SessionWrapperFactory has no getActiveSession(). Auth
    // keys land in $_SESSION directly on that build, so this is the
    // matching read path for the same data we'd otherwise get from the
    // wrapped session. Without this, the entire VLM extraction pipeline
    // skips on every panel upload with "no auth user".
    if ($authUserID === 0) {
        $authUserID = (int) ($_SESSION['authUserID'] ?? 0);
    }
    if ($authUser === '') {
        $authUser = (string) ($_SESSION['authUser'] ?? '');
    }
    if ($authUserID === 0) {
        return '';
    }
    $userRow = sqlQueryNoLog('SELECT uuid FROM users WHERE id = ? LIMIT 1', [$authUserID]);
    if (is_array($userRow) && !empty($userRow['uuid']) && is_string($userRow['uuid']) && strlen($userRow['uuid']) === 16) {
        $hex = bin2hex($userRow['uuid']);
        return substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
            . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
    }
    return $authUser;
}

/**
 * POST a JSON body to the agent and parse the JSON response. Returns
 * an array with keys: status (int http code), data (decoded JSON or
 * null), raw (string body), error (string or null).
 *
 * @param array<string, mixed> $body
 * @param array<int, string>   $extraHeaders Additional `Header: value` strings to add
 * @return array{status: int, data: mixed, raw: string, error: ?string}
 */
function w2_agent_post_json(string $url, array $body, string $bearer, int $timeoutSec = 60, array $extraHeaders = []): array
{
    $payload = json_encode($body, JSON_UNESCAPED_SLASHES);
    if ($payload === false) {
        return ['status' => 0, 'data' => null, 'raw' => '', 'error' => 'json_encode_failed'];
    }
    $ch = curl_init($url);
    if ($ch === false) {
        return ['status' => 0, 'data' => null, 'raw' => '', 'error' => 'curl_init_failed'];
    }
    $headers = array_merge([
        'Content-Type: application/json',
        'Authorization: Bearer ' . $bearer,
        'Accept: application/json',
    ], $extraHeaders);
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_POST           => true,
        CURLOPT_POSTFIELDS     => $payload,
        CURLOPT_HTTPHEADER     => $headers,
        CURLOPT_CONNECTTIMEOUT => 5,
        CURLOPT_TIMEOUT        => $timeoutSec,
        // Local agent runs on the host (loopback); SSL not in play.
    ]);
    $raw = curl_exec($ch);
    $err = curl_error($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    if (!is_string($raw) || $err !== '') {
        return ['status' => $status, 'data' => null, 'raw' => is_string($raw) ? $raw : '', 'error' => $err !== '' ? $err : 'curl_failed'];
    }
    $decoded = json_decode($raw, true);
    return [
        'status' => $status,
        'data'   => $decoded,
        'raw'    => $raw,
        'error'  => null,
    ];
}

/**
 * Best-effort: ask the agent to extract a freshly-uploaded PDF and
 * return the structured JSON (or null on any failure). Caller persists
 * the result into pending_extraction.extraction_json. We never throw —
 * upload UX must keep working even when the agent is offline.
 *
 * @return ?array{extraction_json: mixed, validation_errors: array<int, string>}
 */
function w2_agent_extract_pdf(
    string $patientId,
    string $docType,
    string $documentId,
    ?string $conversationId,
    string $pdfBytes,
    ?string $extractMode = null,
    ?string $mimeType = null,
): array {
    $env = w2_agent_load_env();
    if ($env['hmac_secret'] === '') {
        error_log('w2_agent_extract_pdf: AGENT_HMAC_SECRET unset; skipping extract');
        return ['ok' => false, 'reason' => 'agent_unconfigured'];
    }
    $sub = w2_agent_resolve_user_uuid();
    if ($sub === '') {
        error_log('w2_agent_extract_pdf: no auth user; skipping extract');
        return ['ok' => false, 'reason' => 'no_auth_user'];
    }
    $token = w2_agent_mint_token($env['hmac_secret'], $sub, 'physician');

    $body = [
        'patient_id'        => $patientId,
        'doc_type'          => $docType,
        'document_id'       => $documentId,
        'conversation_id'   => $conversationId,
        'file_bytes_base64' => base64_encode($pdfBytes),
    ];
    if ($mimeType !== null && $mimeType !== '') {
        $body['mime_type'] = $mimeType;
    }

    // The agent honors `X-Extract-Mode: stub` only when its operator
    // sets EXTRACT_TEST_OVERRIDE=allow, so it is safe to forward the
    // override even from a request that wasn't gated server-side: the
    // production agent will ignore it.
    $extraHeaders = [];
    if (in_array($extractMode, ['stub', 'fail', 'non_json'], true)) {
        $extraHeaders[] = 'X-Extract-Mode: ' . $extractMode;
    }

    $resp = w2_agent_post_json($env['api_url'] . '/extract', $body, $token, 90, $extraHeaders);

    // 415 — unsupported content type. Bubble the message up to upload.php
    // so it can show the user a friendly toast ("Word docs aren't
    // supported, please export to PDF") rather than silently leaving the
    // extraction empty.
    if ($resp['status'] === 415 && is_array($resp['data'])) {
        return [
            'ok'      => false,
            'reason'  => 'unsupported_content_type',
            'detail'  => (string) ($resp['data']['detail'] ?? 'unsupported content type'),
            'detected'=> (string) ($resp['data']['data']['detected_content_type'] ?? ''),
        ];
    }
    if ($resp['status'] !== 200 || !is_array($resp['data'])) {
        error_log(sprintf(
            'w2_agent_extract_pdf: agent returned status=%d body=%s',
            $resp['status'],
            substr($resp['raw'], 0, 400),
        ));
        return ['ok' => false, 'reason' => 'agent_error', 'http_status' => $resp['status']];
    }
    $data = $resp['data'];
    if (($data['status'] ?? '') !== 'ok' || !isset($data['data'])) {
        return ['ok' => false, 'reason' => 'agent_error', 'http_status' => $resp['status']];
    }
    // Real Anthropic occasionally returns HTTP 200 with status='ok' BUT
    // extraction_json=null and validation_errors=['LLM returned non-JSON
    // content'] (or similar). The HTTP layer succeeded but the model's
    // emitted text didn't parse. Treat as a failure so upload.php's
    // extraction_failed warning fires and the user sees a toast.
    // Captured 2026-05-07 from the real-Anthropic probe — see
    // memory-bank/plans/plan_upload_audit_v1.md Group D follow-up.
    $extractionJson = $data['data']['extraction_json'] ?? null;
    $agentValidationErrors = is_array($data['data']['validation_errors'] ?? null)
        ? $data['data']['validation_errors']
        : [];
    if ($extractionJson === null) {
        $detail = is_string($agentValidationErrors[0] ?? null)
            ? $agentValidationErrors[0]
            : 'Automatic extraction returned no parseable content.';
        return [
            'ok'      => false,
            'reason'  => 'extraction_failed',
            'detail'  => $detail,
            'http_status' => $resp['status'],
            'validation_errors' => $agentValidationErrors,
            // Anthropic charges for input even when the model emits non-JSON.
            // Surface the real spend so we don't undercount cost on failures.
            'tokens_in'  => (int) ($data['data']['tokens_in']  ?? 0),
            'tokens_out' => (int) ($data['data']['tokens_out'] ?? 0),
        ];
    }
    return [
        'ok'                => true,
        'extraction_json'   => $extractionJson,
        'validation_errors' => $agentValidationErrors,
        // The agent stamps `tier='stub'` when the X-Extract-Mode override
        // fired (gated on EXTRACT_TEST_OVERRIDE=allow). Forwarded through
        // upload.php so review.js can render a "test fixture data" banner.
        'tier'              => is_string($data['data']['tier'] ?? null)
            ? (string) $data['data']['tier']
            : 'vlm',
        // Token counts from the agent's /extract response. Surface them
        // through upload.php so the per-call Anthropic spend is visible
        // (and probes can compute cost). 0 when the stub fired or the
        // upstream didn't supply usage.
        'tokens_in'         => (int) ($data['data']['tokens_in']  ?? 0),
        'tokens_out'        => (int) ($data['data']['tokens_out'] ?? 0),
    ];
}

/**
 * Best-effort: write an Accept-for-Conversation extraction into the
 * agent's Redis-backed session store. Returns true on success. Caller
 * should NOT block on this — the DB row is still authoritative.
 */
function w2_agent_session_put(
    string $conversationId,
    string $documentId,
    string $docType,
    array $extractionJson,
    bool $humanReviewed,
): bool {
    $env = w2_agent_load_env();
    if ($env['hmac_secret'] === '') {
        return false;
    }
    $sub = w2_agent_resolve_user_uuid();
    if ($sub === '') {
        return false;
    }
    $token = w2_agent_mint_token($env['hmac_secret'], $sub, 'physician');
    $body = [
        'conversation_id' => $conversationId,
        'document_id'     => $documentId,
        'doc_type'        => $docType,
        'extraction_json' => $extractionJson,
        'human_reviewed'  => $humanReviewed,
    ];
    $resp = w2_agent_post_json($env['api_url'] . '/extraction/session', $body, $token, 30);
    if ($resp['status'] !== 200) {
        error_log(sprintf(
            'w2_agent_session_put: status=%d body=%s',
            $resp['status'],
            substr($resp['raw'], 0, 400),
        ));
        return false;
    }
    return true;
}
