<?php

/**
 * SMART Launch PHP handler — bridge between panel.js and SmartLauncher.
 *
 * Exposes two actions via GET query string:
 *  ?action=initiate  — starts the authorization-code flow; redirects to /authorize
 *  ?action=callback  — exchanges the code; returns JSON { access_token, expires_in }
 *
 * panel.js calls these endpoints from within the sandboxed iframe.  The token
 * is stored server-side in the PHP session and a copy is returned to panel.js
 * for storage in sessionStorage (per PRD §6 S8 AC4).
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

// Bootstrap OpenEMR (resolve from the module's location in the directory tree).
// The module sits at: interface/modules/custom_modules/oe-module-clinical-copilot/public/
// OpenEMR globals are at:  interface/../globals.php (i.e. 5 levels up).
$globalPath = dirname(__DIR__, 4) . '/globals.php';
if (!is_file($globalPath)) {
    http_response_code(500);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'OpenEMR globals not found.']);
    exit;
}
require_once $globalPath;

use OpenEMR\Common\Acl\AclMain;
use OpenEMR\Core\OEGlobalsBag;
use OpenEMR\Modules\ClinicalCopilot\SmartLauncher;
use Psr\Log\NullLogger;

// ── Security: require an active OpenEMR clinician session ────────────────────
if (empty($_SESSION['authUserID'])) {
    http_response_code(401);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'Not authenticated.']);
    exit;
}

if (!AclMain::aclCheckCore('patients', 'demo')) {
    http_response_code(403);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'ACL check failed.']);
    exit;
}

// ── Parse inputs ─────────────────────────────────────────────────────────────
$action    = $_GET['action'] ?? '';
$pid       = (int) ($_GET['pid'] ?? 0);
$issUrl    = trim($_GET['iss'] ?? '');
$launch    = trim($_GET['launch'] ?? '');
$code      = trim($_GET['code'] ?? '');
$state     = trim($_GET['state'] ?? '');

if ($pid <= 0) {
    http_response_code(400);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'pid is required.']);
    exit;
}

if (empty($issUrl)) {
    http_response_code(400);
    header('Content-Type: application/json');
    echo json_encode(['error' => 'iss is required.']);
    exit;
}

// ── Build SmartLauncher ───────────────────────────────────────────────────────
// Use $GLOBALS['webroot'] directly. OEGlobalsBag::getWebRoot() only exists
// in our fork's master OpenEMR — the deployed image lacks it.
$bag = OEGlobalsBag::getInstance();
$webRoot     = method_exists($bag, 'getWebRoot')
    ? $bag->getWebRoot()
    : (string) ($GLOBALS['webroot'] ?? '');
$redirectUri = (isset($_SERVER['HTTPS']) && $_SERVER['HTTPS'] === 'on' ? 'https' : 'http')
    . '://' . ($_SERVER['HTTP_HOST'] ?? 'localhost')
    . $webRoot
    . '/interface/modules/custom_modules/oe-module-clinical-copilot/public/smart-launch.php'
    . '?action=callback&pid=' . $pid . '&iss=' . rawurlencode($issUrl);

// Client ID is configured via OpenEMR globals; fallback to a dev default.
$clientId = OEGlobalsBag::getInstance()->getString('clinical_copilot_client_id') ?: 'clinical-copilot-dev';

$launcher = new SmartLauncher(new NullLogger(), $redirectUri, $clientId);

// ── Route ─────────────────────────────────────────────────────────────────────
match ($action) {
    'initiate' => handleInitiate($launcher, $issUrl, $launch, $pid),
    'callback' => handleCallback($launcher, $code, $state, $issUrl, $pid),
    default    => (function () {
        http_response_code(400);
        header('Content-Type: application/json');
        echo json_encode(['error' => 'Unknown action.']);
        exit;
    })(),
};

// ── Handlers ──────────────────────────────────────────────────────────────────

function handleInitiate(SmartLauncher $launcher, string $issUrl, string $launch, int $pid): never
{
    try {
        $authUrl = $launcher->initiate($issUrl, $launch, $pid);
        header('Location: ' . $authUrl, true, 302);
        exit;
    } catch (\Throwable $e) {
        error_log('[ClinicalCopilot] SMART initiate failed: ' . $e->getMessage());
        http_response_code(500);
        header('Content-Type: application/json');
        echo json_encode(['error' => 'SMART launch initiation failed.']);
        exit;
    }
}

function handleCallback(SmartLauncher $launcher, string $code, string $state, string $issUrl, int $pid): never
{
    if (empty($code) || empty($state)) {
        http_response_code(400);
        header('Content-Type: application/json');
        echo json_encode(['error' => 'code and state are required.']);
        exit;
    }

    try {
        $tokens = $launcher->exchangeCode($code, $state, $issUrl, $pid);
        header('Content-Type: application/json');
        echo json_encode([
            'access_token' => $tokens['access_token'],
            'expires_in'   => $tokens['expires_in'],
        ]);
        exit;
    } catch (\RuntimeException $e) {
        if (str_contains($e->getMessage(), 'state mismatch')) {
            http_response_code(400);
        } else {
            http_response_code(500);
        }
        error_log('[ClinicalCopilot] SMART callback failed: ' . $e->getMessage());
        header('Content-Type: application/json');
        echo json_encode(['error' => 'Token exchange failed.']);
        exit;
    }
}
