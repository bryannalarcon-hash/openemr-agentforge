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

// Defensive: globals.php returns HTTP 400 "Site ID is missing from
// session data!" when the request arrives without either ?site=… in
// the URL or a session-bound site_id. Existing user sessions can have
// a CACHED default_open_tabs entry that predates our addition of
// ?site=default to the auto-open URL — so a refresh re-fires the
// stale URL and 400s.
//
// Force ?site=default into $_GET BEFORE globals.php sees it. This is
// just a superglobal mutation (no session_start() — that conflicts
// with OpenEMR's custom session handler), so it's safe to do during
// any concurrent login flow.
if (empty($_GET['site']) && empty($_REQUEST['site'])) {
    $_GET['site'] = 'default';
    $_REQUEST['site'] = 'default';
}

require_once __DIR__ . '/../../../../globals.php';

use OpenEMR\Common\Acl\AclMain;
use OpenEMR\Core\OEGlobalsBag;

// ACL gate — clinical users only.
if (!AclMain::aclCheckCore('patients', 'demo')) {
    http_response_code(403);
    echo '<p>Access denied.</p>';
    exit;
}

// Use $GLOBALS['webroot'] directly. OEGlobalsBag::getWebRoot() only exists
// in our fork's master OpenEMR source — the deployed openemr/openemr:latest
// base image is slightly older and lacks the method, which 500'd tab.php
// on Railway. globals.php (loaded above) always populates $GLOBALS['webroot']
// regardless of OpenEMR version.
$webRoot  = (string) ($GLOBALS['webroot'] ?? '');
$fhirBase = $webRoot . '/apis/default/fhir';
$pid      = (int) ($_SESSION['pid'] ?? $GLOBALS['pid'] ?? 0);

/**
 * Return the next scheduled patient WITHIN THE NEXT HOUR (or null if
 * nothing is on the schedule that soon). Returns
 * ['pid' => N, 'startsAt' => 'YYYY-MM-DD HH:MM:SS', 'apptUuid' => 'uuid-str']
 * when found.
 *
 * We don't filter by provider — admin/dev sees all appointments;
 * tighten to `pc_aid = ?` once user→provider mapping is wired.
 */
/**
 * Find the most relevant scheduled appointment for the panel.
 *
 * Priority:
 *   1. An in-progress appointment (started within the last 30min and still
 *      running per pc_endTime). This becomes 'source=scheduled' and pins
 *      the panel through endsAt.
 *   2. The next upcoming appointment within the prewarm window (3h ahead).
 *      'source=upcoming' — panel pins them and shows a countdown to start.
 *   3. null — no relevant appointment.
 */
function nextScheduledWithinOneHour(?int $afterPid = null): ?array
{
    $now = time();
    // Pull a window of candidate appointments (in-progress + next 3h).
    $rows = sqlStatementNoLog(
        "SELECT pc_pid, pc_eventDate, pc_startTime, pc_endTime, pc_duration, uuid
         FROM openemr_postcalendar_events
         WHERE pc_pid IS NOT NULL AND pc_pid != ''
           AND TIMESTAMP(pc_eventDate, pc_startTime) BETWEEN
                 DATE_SUB(NOW(), INTERVAL 30 MINUTE)
             AND DATE_ADD(NOW(), INTERVAL 3 HOUR)
         ORDER BY pc_eventDate ASC, pc_startTime ASC"
    );
    $candidates = [];
    while ($r = sqlFetchArray($rows)) {
        $candidates[] = $r;
    }
    if (empty($candidates)) {
        return null;
    }

    // Pick the first IN-PROGRESS appointment (start <= now < end).
    foreach ($candidates as $r) {
        if ($afterPid !== null && (int) $r['pc_pid'] === $afterPid) continue;
        $startsTs = strtotime((string) $r['pc_eventDate'] . ' ' . (string) $r['pc_startTime']);
        $endsTs = $startsTs + 30 * 60;
        if (!empty($r['pc_endTime']) && $r['pc_endTime'] !== $r['pc_startTime']) {
            $endsTs = strtotime((string) $r['pc_eventDate'] . ' ' . (string) $r['pc_endTime']);
        } elseif (!empty($r['pc_duration'])) {
            $endsTs = $startsTs + (int) $r['pc_duration'];
        }
        if ($startsTs <= $now && $now < $endsTs) {
            return _formatScheduleResult($r, $startsTs, $endsTs, 'scheduled');
        }
    }
    // Otherwise pick the next UPCOMING appointment (start > now).
    foreach ($candidates as $r) {
        if ($afterPid !== null && (int) $r['pc_pid'] === $afterPid) continue;
        $startsTs = strtotime((string) $r['pc_eventDate'] . ' ' . (string) $r['pc_startTime']);
        if ($startsTs > $now) {
            $endsTs = $startsTs + 30 * 60;
            if (!empty($r['pc_endTime']) && $r['pc_endTime'] !== $r['pc_startTime']) {
                $endsTs = strtotime((string) $r['pc_eventDate'] . ' ' . (string) $r['pc_endTime']);
            } elseif (!empty($r['pc_duration'])) {
                $endsTs = $startsTs + (int) $r['pc_duration'];
            }
            return _formatScheduleResult($r, $startsTs, $endsTs, 'upcoming');
        }
    }
    return null;
}

function _formatScheduleResult(array $row, int $startsTs, int $endsTs, string $kind): array
{
    $apptUuid = '';
    $u = $row['uuid'] ?? '';
    if (is_string($u) && strlen($u) === 16) {
        $hex = bin2hex($u);
        $apptUuid = substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
            . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
    } elseif (is_string($u)) {
        $apptUuid = $u;
    }
    return [
        'pid' => (int) $row['pc_pid'],
        'startsAt' => date('Y-m-d H:i:s', $startsTs),
        'endsAt'   => date('Y-m-d H:i:s', $endsTs),
        'apptUuid' => $apptUuid,
        'kind'     => $kind, // 'scheduled' (in-progress) or 'upcoming'
    ];
}

/**
 * Resolve {pid → fhirPatientId, name} for any pid. Empty values when
 * the patient row doesn't exist.
 */
function resolvePatient(int $pid): array
{
    if ($pid <= 0) {
        return ['pid' => 0, 'fhirPatientId' => '', 'name' => ''];
    }
    $row = sqlQueryNoLog(
        'SELECT uuid, fname, lname FROM patient_data WHERE pid = ? LIMIT 1',
        [$pid]
    );
    if (!is_array($row)) {
        return ['pid' => $pid, 'fhirPatientId' => '', 'name' => ''];
    }
    $u = $row['uuid'] ?? '';
    $fhirId = '';
    if (is_string($u) && strlen($u) === 16) {
        $hex = bin2hex($u);
        $fhirId = substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
            . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
    } elseif (is_string($u)) {
        $fhirId = $u;
    }
    return [
        'pid' => $pid,
        'fhirPatientId' => $fhirId,
        'name' => trim((string) ($row['fname'] ?? '') . ' ' . (string) ($row['lname'] ?? '')),
    ];
}

// Tiny on-disk request log so we can see what's actually hitting tab.php
// when intermittent failures happen. Local dev only.
@file_put_contents(
    '/tmp/copilot-tab.log',
    sprintf(
        "[%s] %s %s sid=%s site_get=%s site_sess=%s\n",
        date('H:i:s'),
        $_SERVER['REQUEST_METHOD'] ?? '?',
        ($_SERVER['REQUEST_URI'] ?? '?'),
        substr(session_id() ?: 'NONE', 0, 8),
        $_GET['site'] ?? '(missing)',
        $_SESSION['site_id'] ?? '(missing)',
    ),
    FILE_APPEND
);

// JSON: list patients the current user has authority over. Used by the
// panel's patient picker. Returns up to 50 patients with FHIR uuid + name.
// Filtered by name when ?q=<term> is supplied. Also includes the
// scheduled-soon set so the panel renders in one round-trip (was two,
// causing concurrent session-lock contention).
if (($_GET['action'] ?? '') === 'list-patients') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('Pragma: no-cache');
    $q = trim((string) ($_GET['q'] ?? ''));
    $sql = 'SELECT pid, uuid, fname, lname, DOB, sex FROM patient_data ';
    $bind = [];
    if ($q !== '') {
        $sql .= 'WHERE LOWER(fname) LIKE ? OR LOWER(lname) LIKE ? OR LOWER(CONCAT(fname, " ", lname)) LIKE ? ';
        $like = '%' . strtolower($q) . '%';
        $bind = [$like, $like, $like];
    }
    $sql .= 'ORDER BY lname, fname LIMIT 50';
    $rs = sqlStatementNoLog($sql, $bind);
    $rows = [];
    while ($row = sqlFetchArray($rs)) {
        $u = $row['uuid'] ?? '';
        $fhirId = '';
        if (is_string($u) && strlen($u) === 16) {
            $hex = bin2hex($u);
            $fhirId = substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
                . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
        } elseif (is_string($u)) {
            $fhirId = $u;
        }
        $rows[] = [
            'pid' => (int) $row['pid'],
            'fhirPatientId' => $fhirId,
            'name' => trim((string) $row['fname'] . ' ' . (string) $row['lname']),
            'dob' => (string) ($row['DOB'] ?? ''),
            'sex' => (string) ($row['sex'] ?? ''),
        ];
    }
    // Bundle the scheduled-soon FHIR-id set into the same payload so the
    // picker doesn't have to make a second concurrent fetch.
    $scheduledIds = [];
    $rs2 = sqlStatementNoLog(
        "SELECT pc_pid FROM openemr_postcalendar_events
         WHERE pc_pid IS NOT NULL AND pc_pid != ''
           AND TIMESTAMP(pc_eventDate, pc_startTime) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 1 HOUR)"
    );
    while ($r2 = sqlFetchArray($rs2)) {
        $r = resolvePatient((int) $r2['pc_pid']);
        if ($r['fhirPatientId'] !== '') $scheduledIds[] = $r['fhirPatientId'];
    }
    echo json_encode(['patients' => $rows, 'scheduledSoon' => $scheduledIds]);
    exit;
}

// JSON polling endpoint: panel.js hits /tab.php?action=current-patient every
// few seconds to learn whether the user has opened a different chart since
// the panel last loaded. Returns {pid, fhirPatientId, name}. Empty pid
// means no patient is currently selected in OpenEMR.
if (($_GET['action'] ?? '') === 'current-patient') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('Pragma: no-cache');
    echo json_encode(resolvePatient($pid));
    exit;
}

// JSON: resolves the default working context on panel load.
//   - chart open                  → that patient (source='chart')
//   - appt within next hour       → that patient (source='scheduled', startsAt='...')
//   - otherwise                   → no patient (source='none')
if (($_GET['action'] ?? '') === 'initial-patient') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('Pragma: no-cache');
    $source = 'none';
    $startsAt = '';
    $resolved = resolvePatient(0);
    $apptUuid = '';
    if ($pid > 0) {
        $resolved = resolvePatient($pid);
        $source = 'chart';
        // Look up the active patient's nearest appt within the prewarm
        // window so the panel can fetch a briefing.
        $a = sqlQueryNoLog(
            "SELECT uuid FROM openemr_postcalendar_events
             WHERE pc_pid = ? AND uuid IS NOT NULL
               AND TIMESTAMP(pc_eventDate, pc_startTime) BETWEEN
                     DATE_SUB(NOW(), INTERVAL 30 MINUTE)
                 AND DATE_ADD(NOW(), INTERVAL 3 HOUR)
             ORDER BY pc_eventDate, pc_startTime LIMIT 1",
            [$pid]
        );
        if (is_array($a) && !empty($a['uuid']) && strlen((string) $a['uuid']) === 16) {
            $hex = bin2hex((string) $a['uuid']);
            $apptUuid = substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
                . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
        }
    } else {
        $upcoming = nextScheduledWithinOneHour();
        if ($upcoming !== null) {
            $resolved = resolvePatient($upcoming['pid']);
            // 'scheduled' = appointment is in progress now (panel pins through endsAt).
            // 'upcoming' = future appointment within prewarm window (panel pins
            // and shows countdown until startsAt).
            $source = $upcoming['kind'] ?? 'scheduled';
            $startsAt = $upcoming['startsAt'];
            $apptUuid = $upcoming['apptUuid'] ?? '';
            if (!empty($upcoming['endsAt'])) {
                $resolved['endsAt'] = $upcoming['endsAt'];
            }
        }
    }
    $resolved['source'] = $source;
    if ($startsAt !== '') { $resolved['startsAt'] = $startsAt; }
    if ($apptUuid !== '') { $resolved['apptUuid'] = $apptUuid; }
    echo json_encode($resolved);
    exit;
}

// JSON: returns the next scheduled appointment AFTER a given pid. Used by
// panel.js to auto-advance to the next patient when the current
// appointment ends. ?afterPid=N excludes pid=N from the result.
if (($_GET['action'] ?? '') === 'next-scheduled') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('Pragma: no-cache');
    $afterPid = isset($_GET['afterPid']) ? (int) $_GET['afterPid'] : null;
    $upcoming = nextScheduledWithinOneHour($afterPid);
    if ($upcoming === null) {
        echo json_encode(['empty' => true]);
        exit;
    }
    $resolved = resolvePatient($upcoming['pid']);
    $resolved['source'] = $upcoming['kind'] ?? 'upcoming';
    $resolved['startsAt'] = $upcoming['startsAt'];
    $resolved['endsAt'] = $upcoming['endsAt'];
    $resolved['apptUuid'] = $upcoming['apptUuid'];
    echo json_encode($resolved);
    exit;
}

// JSON: list of patients scheduled within the next hour. Used by the
// picker to mark scheduled patients with a teal badge.
if (($_GET['action'] ?? '') === 'scheduled-soon') {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('Pragma: no-cache');
    $rs = sqlStatementNoLog(
        "SELECT pc_pid, pc_eventDate, pc_startTime
         FROM openemr_postcalendar_events
         WHERE pc_pid IS NOT NULL AND pc_pid != ''
           AND TIMESTAMP(pc_eventDate, pc_startTime) BETWEEN NOW() AND DATE_ADD(NOW(), INTERVAL 1 HOUR)
         ORDER BY pc_eventDate ASC, pc_startTime ASC"
    );
    $out = [];
    while ($row = sqlFetchArray($rs)) {
        $resolved = resolvePatient((int) $row['pc_pid']);
        if ($resolved['fhirPatientId'] !== '') {
            $resolved['startsAt'] = trim((string) $row['pc_eventDate'] . ' ' . (string) $row['pc_startTime']);
            $out[] = $resolved;
        }
    }
    echo json_encode(['scheduled' => $out]);
    exit;
}

// ─────────────────────────────────────────────────────────────────────────────
// Identity token for the agent — HMAC-signed JWT.
//
// The previous implementation called OpenEMR's OAuth password-grant
// endpoint with a hardcoded password ('pass'), which broke the moment a
// user had any other password. Brittle by design: PHP doesn't have the
// user's plaintext password (and shouldn't) once they're logged in.
//
// Replacement: tab.php is already running inside an authenticated
// OpenEMR session — `$_SESSION['authUser']` is the verified clinician.
// We mint a small JWT signed with HMAC-SHA256 using a secret shared
// with the agent (AGENT_HMAC_SECRET). The agent verifies the signature
// and trusts the `sub` claim because only PHP holds the secret.
//
// The JWT carries identity only — NOT a FHIR token. When the agent
// needs to fetch FHIR (cold-cache /chat path), it uses its own SMART
// Backend Services system token. The user's identity from this JWT is
// for ACL gates, cache keys, audit logs.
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

$agentApiUrl = $_ENV['COPILOT_API_URL'] ?? getenv('COPILOT_API_URL') ?: 'http://localhost:3000';
$hmacSecret  = $_ENV['AGENT_HMAC_SECRET'] ?? getenv('AGENT_HMAC_SECRET') ?: '';

/**
 * Look up the user's UUID using OpenEMR's wrapped Symfony session
 * (NOT $_SESSION['authUserID'] — auth values are stored under the
 * `OpenEMR` namespace and accessed via SessionWrapperFactory).
 *
 * Returns the FHIR-shape UUID string for the active user. Falls back to
 * the username when UUID isn't available, then the empty string when
 * the session has no authenticated user (caller must handle that case).
 */
/**
 * Read a value from the OpenEMR session — works against both the
 * fork's master src/ (which has SessionWrapperFactory::getActiveSession())
 * AND the older openemr/openemr:latest base image (which doesn't).
 *
 * The local install always exposes the wrapped session; on Railway the
 * deployed image is slightly older and doesn't have getActiveSession,
 * so fall back to plain $_SESSION['key']. Both paths set the same keys.
 */
function copilotSessionGet(string $key): mixed
{
    $factoryClass = '\\OpenEMR\\Common\\Session\\SessionWrapperFactory';
    if (class_exists($factoryClass) && method_exists($factoryClass, 'getInstance')) {
        $factory = $factoryClass::getInstance();
        if (method_exists($factory, 'getActiveSession')) {
            return $factory->getActiveSession()->get($key);
        }
    }
    return $_SESSION[$key] ?? null;
}

/**
 * Mint the W2 panel's CSRF token. Mirrors `CsrfUtils::collectCsrfToken`
 * exactly (40-char HMAC-SHA256 over subject 'default' keyed on
 * `csrf_private_key`) but works on both API surfaces:
 *
 *  - Modern fork: read/write the secret via the wrapped Symfony session
 *    returned by SessionWrapperFactory::getActiveSession().
 *  - Older deployed openemr/openemr:latest: SessionWrapperFactory has no
 *    getActiveSession(), so use bare $_SESSION['csrf_private_key']. The
 *    old image's CsrfUtils backs onto exactly this slot too, so
 *    verifyCsrfToken still passes.
 *
 * If no secret has been set yet, generate one and persist it. This is
 * the same lazy-init that CsrfUtils::setupCsrfKey performs at login.
 */
function copilotCollectCsrfToken(): string
{
    $key = copilotCsrfPrivateKey();
    if ($key === '') {
        return '';
    }
    return substr(hash_hmac('sha256', 'default', $key), 0, 40);
}

function copilotCsrfPrivateKey(): string
{
    $factoryClass = '\\OpenEMR\\Common\\Session\\SessionWrapperFactory';
    if (class_exists($factoryClass) && method_exists($factoryClass, 'getInstance')) {
        $factory = $factoryClass::getInstance();
        if (method_exists($factory, 'getActiveSession')) {
            $session = $factory->getActiveSession();
            $existing = (string) ($session->get('csrf_private_key') ?? '');
            if ($existing !== '') {
                return $existing;
            }
            $fresh = random_bytes(32);
            $session->set('csrf_private_key', $fresh);
            return $fresh;
        }
    }
    // Older image: bare $_SESSION storage. Mirror CsrfUtils::setupCsrfKey.
    if (!isset($_SESSION['csrf_private_key']) || $_SESSION['csrf_private_key'] === '') {
        $_SESSION['csrf_private_key'] = random_bytes(32);
    }
    return (string) $_SESSION['csrf_private_key'];
}

function resolveUserUuid(): string
{
    $authUserID = (int) (copilotSessionGet('authUserID') ?? 0);
    if ($authUserID === 0) {
        return '';
    }
    $userRow = sqlQueryNoLog(
        'SELECT uuid FROM users WHERE id = ? LIMIT 1',
        [$authUserID]
    );
    if (is_array($userRow) && !empty($userRow['uuid']) && is_string($userRow['uuid']) && strlen($userRow['uuid']) === 16) {
        $hex = bin2hex($userRow['uuid']);
        return substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
            . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
    }
    return (string) (copilotSessionGet('authUser') ?? '');
}

/**
 * Read the active OpenEMR username from the session.
 * Returns empty string when no user is authenticated.
 */
function resolveAuthUsername(): string
{
    return strtolower((string) (copilotSessionGet('authUser') ?? ''));
}

/**
 * Mint a base64url string per RFC 7515 — JWT URL-safe base64, no padding.
 */
function b64url(string $bytes): string
{
    return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}

/**
 * Build an HMAC-SHA256-signed JWT containing the active user's identity.
 * The agent's `buildHmacJwtValidator` verifies the signature with the
 * same secret and trusts the `sub` claim.
 */
function mintAgentToken(string $secret, string $sub, string $clinicianRole): string
{
    $headerJson = json_encode(['alg' => 'HS256', 'typ' => 'JWT'], JSON_UNESCAPED_SLASHES);
    $payload = [
        'iss'  => 'openemr',
        'aud'  => 'agent',
        'sub'  => $sub,
        'role' => $clinicianRole,
        'iat'  => time(),
        'exp'  => time() + 15 * 60,
    ];
    $payloadJson = json_encode($payload, JSON_UNESCAPED_SLASHES);
    $signingInput = b64url($headerJson) . '.' . b64url($payloadJson);
    $signature = hash_hmac('sha256', $signingInput, $secret, true);
    return $signingInput . '.' . b64url($signature);
}

$accessToken = '';

// Resolve the FHIR-shaped UUID + display name for the active patient (if any).
$fhirPatientId = '';
$patientName   = '';
if ($pid > 0) {
    $row = sqlQueryNoLog(
        'SELECT uuid, fname, lname FROM patient_data WHERE pid = ? LIMIT 1',
        [$pid]
    );
    if (is_array($row)) {
        $patientName = trim((string) ($row['fname'] ?? '') . ' ' . (string) ($row['lname'] ?? ''));
        $u = $row['uuid'] ?? '';
        if (is_string($u) && strlen($u) === 16) {
            $hex = bin2hex($u);
            $fhirPatientId = substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
                . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
        } elseif (is_string($u)) {
            $fhirPatientId = $u;
        }
    }
}

// Resolve the FHIR-shaped Appointment UUID for the active patient's
// nearest upcoming appointment (within ~3h ahead, plus a small grace
// window for appointments that just started). Without this, panel.js's
// APPT_ID stays empty and fetchBriefing exits early.
//
// The Appointment FHIR id is stored directly on openemr_postcalendar_events
// in the `uuid` column (FhirAppointmentService SELECTs `uuid AS pc_uuid`).
$fhirApptId = '';
if ($pid > 0) {
    $apptRow = sqlQueryNoLog(
        "SELECT uuid
         FROM openemr_postcalendar_events
         WHERE pc_pid = ?
           AND uuid IS NOT NULL
           AND TIMESTAMP(pc_eventDate, pc_startTime) BETWEEN
                 DATE_SUB(NOW(), INTERVAL 30 MINUTE)
             AND DATE_ADD(NOW(), INTERVAL 3 HOUR)
         ORDER BY pc_eventDate, pc_startTime
         LIMIT 1",
        [$pid]
    );
    if (is_array($apptRow) && !empty($apptRow['uuid'])) {
        $u = $apptRow['uuid'];
        if (is_string($u) && strlen($u) === 16) {
            $hex = bin2hex($u);
            $fhirApptId = substr($hex, 0, 8) . '-' . substr($hex, 8, 4) . '-'
                . substr($hex, 12, 4) . '-' . substr($hex, 16, 4) . '-' . substr($hex, 20, 12);
        } elseif (is_string($u)) {
            $fhirApptId = $u;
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

// Derive the clinician's job role from username convention. Used by the
// agent to tailor the briefing's abstraction level (provider vs nurse vs
// admin). Maps to one of: 'physician', 'nurse_practitioner',
// 'registered_nurse', 'licensed_practical_nurse', 'admin'.
$clinicianRole = 'physician'; // safest default for unknown authorized users
$uname = resolveAuthUsername();
if (str_starts_with($uname, 'np_')) {
    $clinicianRole = 'nurse_practitioner';
} elseif (str_starts_with($uname, 'rn_')) {
    $clinicianRole = 'registered_nurse';
} elseif (str_starts_with($uname, 'lpn_')) {
    $clinicianRole = 'licensed_practical_nurse';
} elseif (str_starts_with($uname, 'fd_') || str_starts_with($uname, 'billing_') || $uname === 'admin') {
    $clinicianRole = 'admin';
} elseif (str_starts_with($uname, 'dr_')) {
    $clinicianRole = 'physician';
}

// Mint the HMAC identity JWT now that we know the user + role. Skip
// the mint when no authenticated session exists (resolveUserUuid
// returns empty) — the panel's getToken() will then surface the
// "session not established" toast rather than minting a sub-less JWT
// the agent would 401 anyway.
$resolvedUid = resolveUserUuid();
if ($hmacSecret !== '' && $resolvedUid !== '') {
    $accessToken = mintAgentToken($hmacSecret, $resolvedUid, $clinicianRole);
}

// Inject globals as a <script> right after <head>. panel.js prefers them
// over the URL-derived defaults.
$injection = "<script>\n"
    . 'window.__COPILOT_API_URL__ = ' . json_encode($agentApiUrl) . ";\n"
    . ($accessToken !== ''
        ? 'window.__COPILOT_TOKEN__ = ' . json_encode($accessToken) . ";\n"
        : '')
    . 'window.__COPILOT_PATIENT_ID__ = ' . json_encode((string) $pid) . ";\n"
    . 'window.__COPILOT_FHIR_PATIENT_ID__ = ' . json_encode($fhirPatientId) . ";\n"
    . 'window.__COPILOT_PATIENT_NAME__ = ' . json_encode($patientName) . ";\n"
    . 'window.__COPILOT_FHIR_APPT_ID__ = ' . json_encode($fhirApptId) . ";\n"
    . 'window.__COPILOT_CLINICIAN_ROLE__ = ' . json_encode($clinicianRole) . ";\n"
    . 'window.__COPILOT_FHIR_BASE__ = ' . json_encode($fhirBase) . ";\n"
    // W2: CSRF token for the in-chat document upload (paperclip + drag-and-drop).
    // Used by panel.js to authenticate POST /upload.php (X-CSRF-Token header
    // and csrf_token_form field; upload.php accepts either).
    //
    // Same OEGlobalsBag/SessionWrapperFactory gap as copilotSessionGet() above:
    // the deployed openemr/openemr:latest image's older SessionWrapperFactory
    // does not expose getActiveSession(). Fall back to an empty CSRF token in
    // that case — the chat path doesn't need it; only /upload.php does, which
    // separately verifies the token at submit-time.
    . 'window.__COPILOT_CSRF_TOKEN__ = ' . json_encode(copilotCollectCsrfToken()) . ";\n"
    . "</script>\n";

$panelHtml = preg_replace(
    '#<head>#i',
    "<head>\n" . $injection,
    $panelHtml,
    1
);

// Cache-bust panel.js / panel.css with the file's mtime so a code update
// doesn't get masked by the browser's stale bytecode cache. Without this,
// users see "Briefing unavailable" / wrong-timing displays for hours
// after a deploy because Chrome holds the old script even on regular
// refresh — only Ctrl+Shift+R defeats it. Mtime suffix turns this from
// a known footgun into "just works."
$jsMtime  = (string) (@filemtime(__DIR__ . '/panel.js')  ?: time());
$cssMtime = (string) (@filemtime(__DIR__ . '/panel.css') ?: time());
$panelHtml = preg_replace(
    '#href="panel\.css"#',
    'href="panel.css?v=' . $cssMtime . '"',
    $panelHtml,
    1
);
$panelHtml = preg_replace(
    '#src="panel\.js"#',
    'src="panel.js?v=' . $jsMtime . '"',
    $panelHtml,
    1
);

// Append query string to panel for any URL-driven code paths.
$_SERVER['QUERY_STRING'] = ltrim($queryString, '?');

header('Content-Type: text/html; charset=utf-8');
echo $panelHtml;
exit;
