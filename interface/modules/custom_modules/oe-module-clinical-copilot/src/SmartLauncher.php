<?php

/**
 * SmartLauncher — SMART on FHIR authorization-code flow handler.
 *
 * Handles two phases of the authorization-code grant:
 *  1. initiate() — builds the authorization URL and stores PKCE/state in the
 *     PHP session, then returns it for the caller to redirect to.
 *  2. exchangeCode() — exchanges the authorization code for access + refresh
 *     tokens and persists them in the PHP session keyed to the patient.
 *
 * Token storage strategy (per PRD §6 S8 acceptance criterion 4):
 *  - Tokens are stored in $_SESSION (server-side), NOT in the browser.
 *  - The JS panel receives only a short-lived opaque handle (the session key)
 *    via the panel.html page, never the raw token.
 *  - Tokens are cleared when the patient changes (clearForPatient()).
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

namespace OpenEMR\Modules\ClinicalCopilot;

use Psr\Log\LoggerInterface;

class SmartLauncher
{
    /**
     * PHP session namespace used by this module to avoid key collisions.
     */
    private const SESSION_NS = 'clinical_copilot_smart';

    /**
     * Length in bytes of the PKCE code-verifier.
     * RFC 7636 requires 43–128 characters; 48 bytes → 64-char base64url.
     */
    private const PKCE_VERIFIER_BYTES = 48;

    public function __construct(
        private readonly LoggerInterface $logger,
        private readonly string $redirectUri,
        private readonly string $clientId,
    ) {
    }

    // -------------------------------------------------------------------------
    // Phase 1 — Initiation
    // -------------------------------------------------------------------------

    /**
     * Build the authorization URL for the given SMART launch context and
     * persist the PKCE verifier + state nonce in the PHP session.
     *
     * @param string $issUrl    The FHIR base URL (iss parameter from the iframe URL).
     * @param string $launch    The SMART launch token (launch parameter).
     * @param int    $patientId The OpenEMR pid for which this launch is scoped.
     *
     * @return string  The full authorization URL to redirect to.
     *
     * @throws \RuntimeException if the well-known discovery endpoint is unreachable.
     */
    public function initiate(string $issUrl, string $launch, int $patientId): string
    {
        $discovery = $this->discoverEndpoints($issUrl);

        $codeVerifier  = $this->generateCodeVerifier();
        $codeChallenge = $this->deriveCodeChallenge($codeVerifier);
        $state         = $this->generateState($patientId);

        $this->persistPending($patientId, $codeVerifier, $state);

        $params = [
            'response_type'         => 'code',
            'client_id'             => $this->clientId,
            'redirect_uri'          => $this->redirectUri,
            'scope'                 => 'launch openid fhirUser patient/*.read user/*.read',
            'launch'                => $launch,
            'state'                 => $state,
            'aud'                   => $issUrl,
            'code_challenge'        => $codeChallenge,
            'code_challenge_method' => 'S256',
        ];

        return $discovery['authorization_endpoint'] . '?' . http_build_query($params);
    }

    // -------------------------------------------------------------------------
    // Phase 2 — Code exchange
    // -------------------------------------------------------------------------

    /**
     * Exchange the authorization code for tokens.
     *
     * Validates the returned state against what was stored in the session, then
     * POSTs to the token endpoint and stores the resulting tokens in the session.
     *
     * @param string $code      The authorization code from the redirect callback.
     * @param string $state     The state nonce echoed back by the authorization server.
     * @param string $issUrl    The FHIR base URL (same as initiation).
     * @param int    $patientId The OpenEMR pid being launched for.
     *
     * @return array{access_token: string, refresh_token: string|null, expires_in: int}
     *
     * @throws \RuntimeException on state mismatch, token endpoint error, or missing token.
     */
    public function exchangeCode(string $code, string $state, string $issUrl, int $patientId): array
    {
        $pending = $this->loadPending($patientId);

        if ($pending === null || $pending['state'] !== $state) {
            throw new \RuntimeException('SMART launch state mismatch — possible CSRF attempt.');
        }

        $discovery = $this->discoverEndpoints($issUrl);

        $payload = [
            'grant_type'    => 'authorization_code',
            'code'          => $code,
            'redirect_uri'  => $this->redirectUri,
            'client_id'     => $this->clientId,
            'code_verifier' => $pending['code_verifier'],
        ];

        $tokenResponse = $this->httpPost($discovery['token_endpoint'], $payload);

        if (empty($tokenResponse['access_token'])) {
            throw new \RuntimeException('Token exchange failed: access_token absent in response.');
        }

        $tokens = [
            'access_token'  => $tokenResponse['access_token'],
            'refresh_token' => $tokenResponse['refresh_token'] ?? null,
            'expires_in'    => (int) ($tokenResponse['expires_in'] ?? 3600),
            'issued_at'     => time(),
            'patient_id'    => $patientId,
        ];

        $this->persistTokens($patientId, $tokens);
        $this->clearPending($patientId);

        $this->logger->info('SMART token exchange complete', ['patient_id' => $patientId]);

        return [
            'access_token'  => $tokens['access_token'],
            'refresh_token' => $tokens['refresh_token'],
            'expires_in'    => $tokens['expires_in'],
        ];
    }

    // -------------------------------------------------------------------------
    // Token retrieval and management
    // -------------------------------------------------------------------------

    /**
     * Return the stored access token for the given patient, or null if none
     * exists or the token has expired.
     *
     * @param int $patientId
     * @return string|null
     */
    public function getAccessToken(int $patientId): ?string
    {
        $tokens = $this->loadTokens($patientId);
        if ($tokens === null) {
            return null;
        }

        $expiresAt = $tokens['issued_at'] + $tokens['expires_in'];
        if (time() >= $expiresAt - 30) {
            // Token expired or about to expire; caller must re-initiate.
            $this->logger->debug('SMART access token expired', ['patient_id' => $patientId]);
            return null;
        }

        return $tokens['access_token'];
    }

    /**
     * Attempt to refresh the access token using the stored refresh token.
     *
     * @param int    $patientId
     * @param string $issUrl
     *
     * @return string  The new access token.
     *
     * @throws \RuntimeException if no refresh token is available or refresh fails.
     */
    public function refreshToken(int $patientId, string $issUrl): string
    {
        $tokens = $this->loadTokens($patientId);
        if ($tokens === null || empty($tokens['refresh_token'])) {
            throw new \RuntimeException('No refresh token available for patient ' . $patientId . '.');
        }

        $discovery = $this->discoverEndpoints($issUrl);

        $payload = [
            'grant_type'    => 'refresh_token',
            'refresh_token' => $tokens['refresh_token'],
            'client_id'     => $this->clientId,
        ];

        $tokenResponse = $this->httpPost($discovery['token_endpoint'], $payload);

        if (empty($tokenResponse['access_token'])) {
            throw new \RuntimeException('Token refresh failed: access_token absent in response.');
        }

        $tokens['access_token'] = $tokenResponse['access_token'];
        $tokens['refresh_token'] = $tokenResponse['refresh_token'] ?? $tokens['refresh_token'];
        $tokens['expires_in']   = (int) ($tokenResponse['expires_in'] ?? 3600);
        $tokens['issued_at']    = time();

        $this->persistTokens($patientId, $tokens);

        $this->logger->info('SMART token refreshed', ['patient_id' => $patientId]);

        return $tokens['access_token'];
    }

    /**
     * Remove all tokens for the given patient from the session.
     * Called on patient switch to enforce the per-patient token isolation
     * requirement (PRD §6 S8 acceptance criterion 4).
     *
     * @param int $patientId
     */
    public function clearForPatient(int $patientId): void
    {
        $ns = &$this->session();
        unset($ns['tokens'][$patientId]);
        unset($ns['pending'][$patientId]);
    }

    /**
     * Return true if a valid (non-expired) token exists for the given patient.
     *
     * @param int $patientId
     * @return bool
     */
    public function hasValidToken(int $patientId): bool
    {
        return $this->getAccessToken($patientId) !== null;
    }

    // -------------------------------------------------------------------------
    // SMART discovery
    // -------------------------------------------------------------------------

    /**
     * Fetch the SMART .well-known/smart-configuration document from the issuer.
     *
     * Result is cached in the session for the duration of the browser session
     * to avoid repeated round-trips.
     *
     * @param string $issUrl
     * @return array{authorization_endpoint: string, token_endpoint: string}
     *
     * @throws \RuntimeException on HTTP error or missing endpoints.
     */
    private function discoverEndpoints(string $issUrl): array
    {
        $cacheKey = 'discovery_' . md5($issUrl);
        $ns = &$this->session();

        if (!empty($ns[$cacheKey])) {
            /** @var array{authorization_endpoint: string, token_endpoint: string} $cached */
            $cached = $ns[$cacheKey];
            return $cached;
        }

        $wellKnown = rtrim($issUrl, '/') . '/.well-known/smart-configuration';
        $raw = $this->httpGet($wellKnown);

        if (empty($raw['authorization_endpoint']) || empty($raw['token_endpoint'])) {
            throw new \RuntimeException(
                'SMART discovery failed: authorization_endpoint or token_endpoint missing from ' . $wellKnown
            );
        }

        $discovery = [
            'authorization_endpoint' => $raw['authorization_endpoint'],
            'token_endpoint'         => $raw['token_endpoint'],
        ];

        $ns[$cacheKey] = $discovery;

        return $discovery;
    }

    // -------------------------------------------------------------------------
    // PKCE helpers
    // -------------------------------------------------------------------------

    /**
     * Generate a cryptographically random PKCE code verifier.
     *
     * @return string base64url-encoded verifier (no padding)
     */
    private function generateCodeVerifier(): string
    {
        $bytes = random_bytes(self::PKCE_VERIFIER_BYTES);
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    /**
     * Derive the S256 code challenge from a code verifier.
     *
     * @param string $verifier
     * @return string base64url-encoded SHA-256 hash
     */
    private function deriveCodeChallenge(string $verifier): string
    {
        $hash = hash('sha256', $verifier, true);
        return rtrim(strtr(base64_encode($hash), '+/', '-_'), '=');
    }

    /**
     * Generate a state nonce that encodes the patient id to allow validation
     * on callback without a separate lookup.
     *
     * @param int $patientId
     * @return string
     */
    private function generateState(int $patientId): string
    {
        $random = bin2hex(random_bytes(16));
        return 'p' . $patientId . '_' . $random;
    }

    // -------------------------------------------------------------------------
    // Session helpers
    // -------------------------------------------------------------------------

    /**
     * Return a reference to the module's session namespace array.
     * All session keys for this module are nested under self::SESSION_NS to
     * avoid collisions with OpenEMR core and other modules.
     *
     * Declared protected so test doubles can substitute an in-memory array.
     *
     * @return array<string, mixed>
     */
    protected function &session(): array
    {
        if (!isset($_SESSION[self::SESSION_NS])) {
            $_SESSION[self::SESSION_NS] = [];
        }
        return $_SESSION[self::SESSION_NS];
    }

    /**
     * @param int    $patientId
     * @param string $codeVerifier
     * @param string $state
     */
    private function persistPending(int $patientId, string $codeVerifier, string $state): void
    {
        $ns = &$this->session();
        $ns['pending'][$patientId] = [
            'code_verifier' => $codeVerifier,
            'state'         => $state,
        ];
    }

    /**
     * @param int $patientId
     * @return array{code_verifier: string, state: string}|null
     */
    private function loadPending(int $patientId): ?array
    {
        $ns = &$this->session();
        $pending = $ns['pending'][$patientId] ?? null;
        if (!is_array($pending)) {
            return null;
        }
        return $pending;
    }

    /**
     * @param int $patientId
     */
    private function clearPending(int $patientId): void
    {
        $ns = &$this->session();
        unset($ns['pending'][$patientId]);
    }

    /**
     * @param int                                                                                                                    $patientId
     * @param array{access_token: string, refresh_token: string|null, expires_in: int, issued_at: int, patient_id: int} $tokens
     */
    private function persistTokens(int $patientId, array $tokens): void
    {
        $ns = &$this->session();
        $ns['tokens'][$patientId] = $tokens;
    }

    /**
     * @param int $patientId
     * @return array{access_token: string, refresh_token: string|null, expires_in: int, issued_at: int, patient_id: int}|null
     */
    private function loadTokens(int $patientId): ?array
    {
        $ns = &$this->session();
        $tokens = $ns['tokens'][$patientId] ?? null;
        if (!is_array($tokens)) {
            return null;
        }
        return $tokens;
    }

    // -------------------------------------------------------------------------
    // HTTP helpers (thin wrappers so unit tests can substitute)
    // -------------------------------------------------------------------------

    /**
     * Perform an HTTP GET and return the decoded JSON body.
     *
     * @param string $url
     * @return array<string, mixed>
     * @throws \RuntimeException on HTTP error
     */
    protected function httpGet(string $url): array
    {
        $context = stream_context_create([
            'http' => [
                'method'          => 'GET',
                'ignore_errors'   => true,
                'timeout'         => 10,
            ],
        ]);

        $raw = file_get_contents($url, false, $context);

        if ($raw === false) {
            throw new \RuntimeException('HTTP GET failed for ' . $url);
        }

        $data = json_decode($raw, true);
        if (!is_array($data)) {
            throw new \RuntimeException('Unexpected non-JSON response from ' . $url);
        }

        return $data;
    }

    /**
     * Perform an HTTP POST with form-encoded body and return the decoded JSON.
     *
     * @param string               $url
     * @param array<string, mixed> $fields
     * @return array<string, mixed>
     * @throws \RuntimeException on HTTP error
     */
    protected function httpPost(string $url, array $fields): array
    {
        $body = http_build_query($fields);

        $context = stream_context_create([
            'http' => [
                'method'        => 'POST',
                'header'        => "Content-Type: application/x-www-form-urlencoded\r\n"
                                 . 'Content-Length: ' . strlen($body) . "\r\n",
                'content'       => $body,
                'ignore_errors' => true,
                'timeout'       => 10,
            ],
        ]);

        $raw = file_get_contents($url, false, $context);

        if ($raw === false) {
            throw new \RuntimeException('HTTP POST failed for ' . $url);
        }

        $data = json_decode($raw, true);
        if (!is_array($data)) {
            throw new \RuntimeException('Unexpected non-JSON response from ' . $url);
        }

        return $data;
    }
}
