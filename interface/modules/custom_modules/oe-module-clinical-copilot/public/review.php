<?php

/**
 * W2 review screen — standalone front-desk path.
 *
 * Renders the side-by-side review component for an in-flight document
 * extraction. Loads the pending_extraction row, the source document
 * metadata, and bootstraps the shared review.js component which renders
 * the PDF preview + editable form + three-way outcome buttons.
 *
 * The same shared component is also mounted as a modal overlay inside the
 * chat panel (Wave 2 Track C). Keeping the markup minimal here lets both
 * mount points share review.js + review.css without duplication.
 *
 * Wave 1 scope: scaffolding. Form posts go to review.php?action=accept_db|
 * accept_session|deny but the server-side handlers are stubs (return 200);
 * Wave 2 wires them to OpenEMR services (accept_db) and the agent
 * /extraction/session endpoint (accept_session).
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

require_once __DIR__ . '/../../../../globals.php';

// Form submit path. Wave 1: stub responses (200) for each action; Wave 2
// wires accept_db -> OpenEMR services, accept_session -> agent
// /extraction/session, deny -> mark row only.
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST' && isset($_GET['submit'])) {
    header('content-type: application/json; charset=utf-8');
    $pendingId = isset($_POST['pending_id']) ? (int) $_POST['pending_id'] : 0;
    $action = isset($_POST['action']) ? (string) $_POST['action'] : '';
    $allowedActions = ['accept_db', 'accept_session', 'deny'];
    if ($pendingId <= 0 || !in_array($action, $allowedActions, true)) {
        http_response_code(400);
        echo json_encode(['status' => 'error', 'error' => 'invalid_input']);
        exit;
    }
    $statusByAction = [
        'accept_db' => 'accepted_db',
        'accept_session' => 'accepted_session',
        'deny' => 'denied',
    ];
    sqlStatement(
        'UPDATE pending_extraction SET status = ?, edited_json = ?, reviewed_at = NOW(), reviewer_id = ? WHERE id = ?',
        [
            $statusByAction[$action],
            isset($_POST['edited_json']) ? (string) $_POST['edited_json'] : null,
            (int) ($_SESSION['authUserID'] ?? 0),
            $pendingId,
        ],
    );
    echo json_encode(['status' => 'ok', 'action' => $action]);
    exit;
}

$pendingId = isset($_GET['id']) ? (int) $_GET['id'] : 0;
if ($pendingId <= 0) {
    http_response_code(400);
    echo 'invalid id';
    exit;
}

$row = sqlQuery(
    'SELECT id, document_id, patient_id, doc_type, status, extraction_json, edited_json, conversation_id '
    . 'FROM pending_extraction WHERE id = ?',
    [$pendingId],
);
if (!$row) {
    http_response_code(404);
    echo 'not found';
    exit;
}

$webRoot = (string) ($GLOBALS['webroot'] ?? '');
$publicPath = $webRoot . '/interface/modules/custom_modules/oe-module-clinical-copilot/public';

// Cache-bust review.js / review.css with the file's mtime so a code
// update doesn't get masked by the browser's stale cache. Mirrors
// tab.php's pattern for panel.js / panel.css.
$reviewJsMtime  = (string) (@filemtime(__DIR__ . '/review/review.js')  ?: time());
$reviewCssMtime = (string) (@filemtime(__DIR__ . '/review/review.css') ?: time());

// Bootstrap data passed to review.js via window.__W2_REVIEW_BOOT__.
//
// document_url MUST include `patient_id`. We additionally pass
// `as_file=false&original_file=true&disable_exit=false&show_original=true`
// (mirroring interface/patient_file/summary/demographics.php:320) so the
// browser renders the PDF INLINE in the iframe instead of treating it as
// an attachment — `as_file=true` triggers Content-Disposition: attachment
// which some browsers handle by opening the doc in a new tab, which
// the user reported as the symptom of bug #6.
$documentUrl = $webRoot
    . '/controller.php?document&retrieve'
    . '&patient_id=' . urlencode((string) $row['patient_id'])
    . '&document_id=' . urlencode((string) $row['document_id'])
    . '&as_file=false'
    . '&original_file=true'
    . '&disable_exit=false'
    . '&show_original=true';

$boot = [
    'pending_id'      => (int) $row['id'],
    'document_id'     => (string) $row['document_id'],
    'patient_id'      => (string) $row['patient_id'],
    'doc_type'        => (string) $row['doc_type'],
    'status'          => (string) $row['status'],
    'extraction_json' => $row['extraction_json'] !== null ? json_decode((string) $row['extraction_json'], true) : null,
    'edited_json'     => $row['edited_json'] !== null ? json_decode((string) $row['edited_json'], true) : null,
    'conversation_id' => $row['conversation_id'],
    'document_url'    => $documentUrl,
];

?><!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <title>Review extracted document</title>
    <link rel="stylesheet" href="<?= htmlspecialchars($publicPath . '/review/review.css?v=' . $reviewCssMtime, ENT_QUOTES) ?>">
</head>
<body>
    <main id="w2-review-root" data-pending-id="<?= (int) $row['id'] ?>"></main>
    <script>
        window.__W2_REVIEW_BOOT__ = <?= json_encode($boot, JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT) ?>;
    </script>
    <script type="module" src="<?= htmlspecialchars($publicPath . '/review/review.js?v=' . $reviewJsMtime, ENT_QUOTES) ?>"></script>
</body>
</html>
