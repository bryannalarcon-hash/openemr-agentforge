<?php

/**
 * `current-patient.php` — JSON endpoint that returns the OpenEMR
 * session's currently-selected patient, surfaced for the modern
 * dashboard SPA so it can pin the active patient atop the picker.
 *
 * Auth: relies on the OpenEMR UI session cookie. When called without
 * an authenticated session, returns `{}` (no error — the SPA falls
 * back to the unsorted picker).
 *
 * Response shape:
 *   { "pid": <int|null>, "fhirPatientId": <uuid|null>, "name": <string|null> }
 *
 * Mirrors the co-pilot's `tab.php?action=current-patient` endpoint
 * but lives under our module's public/ so the SPA can fetch it
 * cross-route without a tab.php round-trip.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

// Defensive: globals.php returns HTTP 400 "Site ID is missing from
// session data!" when the request arrives without either ?site=… or
// a session-bound site_id. Force ?site=default before globals.php
// sees it — same pattern as `oe-module-clinical-copilot/public/tab.php`.
if (empty($_GET['site']) && empty($_REQUEST['site'])) {
    $_GET['site'] = 'default';
    $_REQUEST['site'] = 'default';
}

// From `…/oe-module-modern-dashboard/api/current-patient.php` we go
// up 4 levels to reach the OpenEMR `/interface` directory where
// globals.php lives.
require_once __DIR__ . '/../../../../globals.php';

use OpenEMR\Common\Csrf\CsrfUtils;
use OpenEMR\Common\Uuid\UuidRegistry;

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store, no-cache, must-revalidate');
header('Pragma: no-cache');

$session = $GLOBALS['oer_session'] ?? null;

// `globals.php` exposes the session pid via $GLOBALS['pid'] OR the
// current session bag. Either form is acceptable here.
$pid = isset($GLOBALS['pid']) ? (int) $GLOBALS['pid'] : 0;

if ($pid <= 0) {
    echo json_encode((object) []);
    exit;
}

// Resolve UUID + display name for the active pid.
$row = sqlQuery(
    'SELECT uuid, fname, mname, lname FROM patient_data WHERE pid = ? LIMIT 1',
    [$pid]
);
if (!is_array($row)) {
    echo json_encode((object) []);
    exit;
}

$fhirId = null;
if (!empty($row['uuid'])) {
    try {
        $candidate = UuidRegistry::uuidToString($row['uuid']);
        if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $candidate) === 1) {
            $fhirId = $candidate;
        }
    } catch (\Throwable $err) {
        // Leave fhirId null — the SPA falls back to picker-by-name.
        error_log('[modern-dashboard] uuidToString failed for pid=' . $pid . ': ' . $err->getMessage());
    }
}

$nameParts = array_filter([
    trim((string) ($row['fname'] ?? '')),
    trim((string) ($row['mname'] ?? '')),
    trim((string) ($row['lname'] ?? '')),
], static fn(string $s): bool => $s !== '');
$name = $nameParts !== [] ? implode(' ', $nameParts) : null;

echo json_encode([
    'pid'           => $pid,
    'fhirPatientId' => $fhirId,
    'name'          => $name,
]);
