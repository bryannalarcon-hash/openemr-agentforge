<?php

/**
 * Clinical Co-Pilot — full-frame tab page.
 *
 * Loaded by OpenEMR into the "ccp" bottom tab.  Renders panel.html inline so
 * the agent service URL + a freshly-minted user token can be injected via
 * `window.__COPILOT_*__` globals (skipping the SMART OAuth dance for local
 * dev — the user is already authenticated to the OpenEMR session).
 *
 * For production deploy, replace the password-grant token mint with a proper
 * SMART authorization-code flow (see smart-launch.php which still implements
 * that path).
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

require_once __DIR__ . '/../../../../globals.php';

use OpenEMR\Common\Acl\AclMain;
use OpenEMR\Core\OEGlobalsBag;

// ACL gate — clinical users only.
if (!AclMain::aclCheckCore('patients', 'demo')) {
    http_response_code(403);
    echo '<p>Access denied.</p>';
    exit;
}

$webRoot  = OEGlobalsBag::getInstance()->getWebRoot();
$fhirBase = $webRoot . '/apis/default/fhir';
$pid      = (int) ($GLOBALS['pid'] ?? 0);

// ─────────────────────────────────────────────────────────────────────────────
// Local-dev token mint via password grant.
//
// Reads OAUTH_CLIENT_ID + OAUTH_CLIENT_SECRET from /etc/agentforge/copilot.env
// (mounted into the container) OR from $_ENV/$_SERVER. Falls back to *no
// token* (panel.js will then fall through to the SMART dance if the env vars
// aren't set — production behavior).
// ─────────────────────────────────────────────────────────────────────────────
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

$clientId     = $_ENV['OAUTH_CLIENT_ID']     ?? getenv('OAUTH_CLIENT_ID')     ?: '';
$clientSecret = $_ENV['OAUTH_CLIENT_SECRET'] ?? getenv('OAUTH_CLIENT_SECRET') ?: '';
$agentApiUrl  = $_ENV['COPILOT_API_URL']     ?? getenv('COPILOT_API_URL')     ?: 'http://localhost:3000';

$accessToken = '';
if ($clientId && $clientSecret) {
    // Default: container reaches itself at https://localhost:443. Override
    // via OAUTH_TOKEN_URL in copilot.env if running outside Docker.
    $tokenUrl = $_ENV['OAUTH_TOKEN_URL'] ?? getenv('OAUTH_TOKEN_URL') ?: 'https://localhost:443/oauth2/default/token';
    $userName = $_SESSION['authUser'] ?? 'admin';
    $body = http_build_query([
        'grant_type'    => 'password',
        'client_id'     => $clientId,
        'client_secret' => $clientSecret,
        'user_role'     => 'users',
        'username'      => $userName,
        'password'      => $_ENV['OE_PASS'] ?? getenv('OE_PASS') ?? 'pass',
        'scope'         => 'openid fhirUser offline_access user/Patient.read user/Condition.read user/MedicationRequest.read user/Observation.read user/AllergyIntolerance.read user/Encounter.read user/Practitioner.read user/Appointment.read user/DocumentReference.read',
    ]);
    $ctx = stream_context_create([
        'http' => [
            'method'  => 'POST',
            'header'  => "Content-Type: application/x-www-form-urlencoded\r\n",
            'content' => $body,
            'ignore_errors' => true,
            'timeout' => 10,
        ],
        'ssl' => [
            'verify_peer'      => false,
            'verify_peer_name' => false,
        ],
    ]);
    $resp = @file_get_contents($tokenUrl, false, $ctx);
    if ($resp !== false) {
        $json = json_decode($resp, true);
        if (is_array($json) && isset($json['access_token'])) {
            $accessToken = (string) $json['access_token'];
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Render panel.html inline with injected globals.
// ─────────────────────────────────────────────────────────────────────────────
$panelHtml = file_get_contents(__DIR__ . '/panel.html');

$queryString = '?pid=' . rawurlencode((string) $pid)
    . '&iss=' . rawurlencode($fhirBase)
    . '&launch=' . rawurlencode('copilot-' . $pid);

// Inject globals as a <script> right after <head>. panel.js prefers them
// over the URL-derived defaults.
$injection = "<script>\n"
    . 'window.__COPILOT_API_URL__ = ' . json_encode($agentApiUrl) . ";\n"
    . ($accessToken !== ''
        ? 'window.__COPILOT_TOKEN__ = ' . json_encode($accessToken) . ";\n"
        : '')
    . 'window.__COPILOT_PATIENT_ID__ = ' . json_encode((string) $pid) . ";\n"
    . 'window.__COPILOT_FHIR_BASE__ = ' . json_encode($fhirBase) . ";\n"
    . "</script>\n";

$panelHtml = preg_replace(
    '#<head>#i',
    "<head>\n" . $injection,
    $panelHtml,
    1
);

// Append query string to panel for any URL-driven code paths.
$_SERVER['QUERY_STRING'] = ltrim($queryString, '?');

header('Content-Type: text/html; charset=utf-8');
echo $panelHtml;
exit;
