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
require_once __DIR__ . '/agent_bridge.php';
require_once __DIR__ . '/accept_db.php';
require_once __DIR__ . '/dup_check.php';

// Form submit path. Wave 2 wires accept_session → agent
// /extraction/session so the chat handler can read the extraction from
// Redis and inject it into the LLM context. Without that step the
// agent's reply is a content-free generic acknowledgment because
// `attachedDocs` references a Redis key that was never populated.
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
    $editedJson = isset($_POST['edited_json']) ? (string) $_POST['edited_json'] : null;

    // accept_db: dispatch to the per-doc-type writer FIRST, then only
    // flip pending_extraction.status to 'accepted_db' when the dispatcher
    // returns ok=true. The previous code flipped status unconditionally
    // before the dispatcher ran, which masked dispatcher failures (a
    // failed accept_db looked like a successful one to anyone querying
    // the table). Currently only lab_pdf has a full writer implementation;
    // intake_form / medication_list return a structured "not_implemented"
    // response so the UI can surface a "feature not yet wired" toast.
    $acceptDbMeta = ['attempted' => false];
    if ($action === 'accept_db') {
        $row = sqlQuery(
            'SELECT document_id, patient_id, doc_type, extraction_json FROM pending_extraction WHERE id = ?',
            [$pendingId],
        );
        $documentId = is_array($row) ? (string) ($row['document_id'] ?? '') : '';
        $docType    = is_array($row) ? (string) ($row['doc_type'] ?? '') : '';
        $patientId  = is_array($row) ? (int) ($row['patient_id'] ?? 0) : 0;
        $jsonStr = $editedJson;
        if ($jsonStr === null && is_array($row) && $row['extraction_json'] !== null) {
            $jsonStr = (string) $row['extraction_json'];
        }
        $extraction = $jsonStr !== null ? json_decode($jsonStr, true) : null;
        if ($documentId !== '' && $patientId > 0 && is_array($extraction)) {
            $acceptDbMeta['attempted'] = true;
            try {
                $acceptDbMeta = array_merge(
                    $acceptDbMeta,
                    w2_accept_db_dispatch($docType, $patientId, $documentId, $extraction),
                );
            } catch (\Throwable $e) {
                $acceptDbMeta['ok']     = false;
                $acceptDbMeta['reason'] = 'service_write_failed';
                $acceptDbMeta['detail'] = $e->getMessage();
            }
        } else {
            // Caller-side preconditions failed (no document, no patient,
            // no extraction). Surface a structured reason so panel.js can
            // show a non-success toast.
            $acceptDbMeta['ok'] = false;
            $acceptDbMeta['reason'] = $patientId <= 0
                ? 'invalid_patient_id'
                : ($documentId === '' ? 'missing_document_id' : 'missing_extraction');
        }
    }

    // Decide the new status. accept_session / deny always flip; accept_db
    // only flips when the dispatcher succeeded — a failed accept_db keeps
    // the row at its prior status (typically 'pending') so the user can
    // retry. The edited_json + reviewer fields update regardless.
    $newStatus = $statusByAction[$action];
    if ($action === 'accept_db' && (($acceptDbMeta['ok'] ?? false) !== true)) {
        // Re-read current status to preserve it.
        $statusRow = sqlQuery('SELECT status FROM pending_extraction WHERE id = ?', [$pendingId]);
        $newStatus = is_array($statusRow) ? (string) ($statusRow['status'] ?? 'pending') : 'pending';
    }
    sqlStatement(
        'UPDATE pending_extraction SET status = ?, edited_json = ?, reviewed_at = NOW(), reviewer_id = ? WHERE id = ?',
        [
            $newStatus,
            $editedJson,
            (int) ($_SESSION['authUserID'] ?? 0),
            $pendingId,
        ],
    );

    // accept_session AND accept_db both mirror the (possibly edited)
    // extraction JSON into the agent's Redis-backed session store so
    // /chat's buildAttachmentContext can summarise the doc for the LLM
    // on later turns. Without this on accept_db, the user could ask
    // "tell me about the docs i uploaded" and the agent would have no
    // context — the data lives in chart tables but not in the
    // conversation-scoped session store. The chart row remains the
    // source of truth for clinical reasoning; the session-store entry
    // is a 24h-TTL convenience for the chat thread the upload happened in.
    $sessionMeta = ['attempted' => false, 'ok' => false];
    if ($action === 'accept_session' || $action === 'accept_db') {
        $row = sqlQuery(
            'SELECT document_id, doc_type, conversation_id, extraction_json FROM pending_extraction WHERE id = ?',
            [$pendingId],
        );
        $convId = isset($_POST['conversation_id']) && $_POST['conversation_id'] !== ''
            ? (string) $_POST['conversation_id']
            : (is_array($row) ? (string) ($row['conversation_id'] ?? '') : '');
        $documentId = is_array($row) ? (string) ($row['document_id'] ?? '') : '';
        $docType    = is_array($row) ? (string) ($row['doc_type'] ?? '') : '';
        $jsonStr = $editedJson;
        if ($jsonStr === null && is_array($row) && $row['extraction_json'] !== null) {
            $jsonStr = (string) $row['extraction_json'];
        }
        $extraction = $jsonStr !== null ? json_decode($jsonStr, true) : null;
        if ($convId !== '' && $documentId !== '' && is_array($extraction)) {
            $sessionMeta['attempted'] = true;
            // human_reviewed=true for accept_db (clinician deliberately
            // accepted to chart) and accept_session (clinician accepted
            // for conversation). Both signal the answerer that the
            // extraction has been validated by a human.
            $sessionMeta['ok'] = w2_agent_session_put(
                $convId,
                $documentId,
                $docType,
                $extraction,
                true,
            );
        }
    }
    echo json_encode([
        'status'    => 'ok',
        'action'    => $action,
        'session'   => $sessionMeta,
        'accept_db' => $acceptDbMeta,
    ]);
    exit;
}

$pendingId = isset($_GET['id']) ? (int) $_GET['id'] : 0;
if ($pendingId <= 0) {
    http_response_code(400);
    echo 'invalid id';
    exit;
}

$row = sqlQuery(
    'SELECT id, document_id, patient_id, doc_type, status, extraction_json, edited_json, conversation_id, '
    . 'COALESCE(extraction_tier, "vlm") AS extraction_tier '
    . 'FROM pending_extraction WHERE id = ?',
    [$pendingId],
);
if (!$row) {
    http_response_code(404);
    echo 'not found';
    exit;
}

// Resolve the active chart's name for the patient_id on this row so the
// review UI can compare the document's printed name against the chart
// the user is about to write to. Matched on extracted
// patient_name_on_document — see review.js's mismatch banner.
$activePatientName = '';
if (((int) $row['patient_id']) > 0) {
    $patientRow = sqlQuery(
        'SELECT fname, mname, lname FROM patient_data WHERE pid = ? LIMIT 1',
        [(int) $row['patient_id']],
    );
    if (is_array($patientRow)) {
        $parts = array_filter([
            (string) ($patientRow['fname'] ?? ''),
            (string) ($patientRow['mname'] ?? ''),
            (string) ($patientRow['lname'] ?? ''),
        ], static fn($s) => trim($s) !== '');
        $activePatientName = trim(implode(' ', $parts));
    }
}

// Original uploaded filename (`documents.name`). Threaded through to
// review.js → postMessage → panel.js → chat attachedDocs → citation
// chip label. Plan §6 Group B Δ6.
//
// Also pull `documents.hash` here so we can refresh the file-level
// dup-check state at modal-open time. The same check ran on upload,
// but the user wants the warning visible INSIDE the review modal
// (not just as the corner toast panel.js fires before the modal
// opens). Refreshing on render keeps the banner accurate even if
// the modal is opened later from history / multi-upload queue.
$documentName = '';
$documentHash = '';
$docRow = sqlQuery(
    'SELECT name, hash FROM documents WHERE id = ? LIMIT 1',
    [(int) $row['document_id']],
);
if (is_array($docRow)) {
    $documentName = (string) ($docRow['name'] ?? '');
    $documentHash = (string) ($docRow['hash'] ?? '');
}

// File-level dup-check refresh. Patient-scoped — same bytes under
// a different chart never flag. Returns null when there's no prior
// import; review.js renders the banner only when this is non-null.
$dupCheckFile = null;
if (((int) $row['patient_id']) > 0 && $documentHash !== '') {
    $dupCheckFile = w2_dup_check_file(
        (int) $row['patient_id'],
        (int) $row['document_id'],
        $documentHash,
    );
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
    'pending_id'           => (int) $row['id'],
    'document_id'          => (string) $row['document_id'],
    'document_name'        => $documentName,
    'patient_id'           => (string) $row['patient_id'],
    'doc_type'             => (string) $row['doc_type'],
    'status'               => (string) $row['status'],
    'extraction_json'      => $row['extraction_json'] !== null ? json_decode((string) $row['extraction_json'], true) : null,
    'edited_json'          => $row['edited_json'] !== null ? json_decode((string) $row['edited_json'], true) : null,
    'conversation_id'      => $row['conversation_id'],
    'document_url'         => $documentUrl,
    'active_patient_name'  => $activePatientName,
    // 'vlm' (real Anthropic), 'stub' (test fixture override fired), or
    // 'session' / 'db' for cached paths. review.js shows a banner when
    // tier === 'stub' so a clinician never mistakes canned data for a
    // real extraction.
    'extraction_tier'      => (string) $row['extraction_tier'],
    // File-level dup-check state, refreshed at modal-open. When the
    // same bytes were already imported for this patient, review.js
    // renders a yellow banner (same shape as patient-mismatch) so
    // the clinician sees the warning while reviewing — not just
    // the 6s corner toast that flashes pre-modal-open.
    'dup_check'            => ['file' => $dupCheckFile],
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
