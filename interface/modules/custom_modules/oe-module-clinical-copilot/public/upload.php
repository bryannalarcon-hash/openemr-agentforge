<?php

/**
 * W2 document upload entry point.
 *
 * Accepts a multipart upload (file + patient_id + doc_type [+ conversation_id]),
 * persists the file via library/documents.php addNewDocument(), inserts a
 * pending_extraction row with status='pending', forwards the file path to
 * the agent's /extract endpoint, stores the returned extraction JSON, and
 * redirects to review.php?id=<pending_extraction_id>.
 *
 * Authentication: re-uses OpenEMR's session-bound auth (the user clicked
 * "Upload" inside the chat panel which lives behind tab.php authentication).
 *
 * Wave 1 scope: scaffolding only — the agent /extract call returns its
 * stub for the synthetic fixtures, and the review handler is implemented
 * in Wave 2 (this file's only output is the redirect to review.php).
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

require_once __DIR__ . '/../../../../globals.php';
require_once __DIR__ . '/../../../../../library/documents.php';

use OpenEMR\Common\Csrf\CsrfUtils;

header('content-type: application/json; charset=utf-8');

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    http_response_code(405);
    echo json_encode(['status' => 'error', 'error' => 'method_not_allowed']);
    exit;
}

// CSRF — accept either the standard token field or the X-CSRF-Token header
// (the chat panel posts via fetch with the header form).
$csrfToken = $_POST['csrf_token_form']
    ?? ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? '');
if (!CsrfUtils::verifyCsrfToken((string) $csrfToken)) {
    http_response_code(403);
    echo json_encode(['status' => 'error', 'error' => 'csrf']);
    exit;
}

$patientId = isset($_POST['patient_id']) ? (string) $_POST['patient_id'] : '';
$docType = isset($_POST['doc_type']) ? (string) $_POST['doc_type'] : '';
$conversationId = isset($_POST['conversation_id']) ? (string) $_POST['conversation_id'] : null;

$allowedDocTypes = ['lab_pdf', 'intake_form', 'medication_list'];
if ($patientId === '' || !in_array($docType, $allowedDocTypes, true)) {
    http_response_code(400);
    echo json_encode(['status' => 'error', 'error' => 'invalid_input']);
    exit;
}

if (!isset($_FILES['file']) || !is_array($_FILES['file']) || ($_FILES['file']['error'] ?? -1) !== UPLOAD_ERR_OK) {
    http_response_code(400);
    echo json_encode(['status' => 'error', 'error' => 'no_file']);
    exit;
}

// Persist via OpenEMR's existing helper. addNewDocument writes to the
// documents table and returns the resulting document id (or 0 on failure).
$tmpPath = (string) $_FILES['file']['tmp_name'];
$origName = (string) $_FILES['file']['name'];
$mime = (string) ($_FILES['file']['type'] ?? 'application/octet-stream');
$size = (int) ($_FILES['file']['size'] ?? 0);
$categoryName = match ($docType) {
    'lab_pdf' => 'Lab Report',
    'intake_form' => 'Patient Information',
    'medication_list' => 'Medical Record',
    default => 'Patient Information',
};

// addNewDocument(filename, category, owner, patient, mime, size, path)
$docId = addNewDocument(
    $origName,
    $categoryName,
    (int) $patientId,
    $_SESSION['authUserID'] ?? 0,
    $mime,
    $size,
    $tmpPath,
);
if (!$docId) {
    http_response_code(500);
    echo json_encode(['status' => 'error', 'error' => 'persist_failed']);
    exit;
}

// Insert pending_extraction row.
sqlStatement(
    'INSERT INTO pending_extraction (document_id, patient_id, doc_type, status, conversation_id) '
    . 'VALUES (?, ?, ?, ?, ?)',
    [(string) $docId, (int) $patientId, $docType, 'pending', $conversationId],
);
$pendingId = (int) sqlInsert('SELECT LAST_INSERT_ID() AS id', []);

// Wave 1: return the pending_extraction id and the document id; the chat
// panel uses this to navigate the user to review.php?id=<pendingId>.
// Wave 2 will additionally call agent /extract synchronously here and
// return the extraction JSON inline so review.php can render immediately.
echo json_encode([
    'status' => 'ok',
    'data' => [
        'pending_id' => $pendingId,
        'document_id' => (string) $docId,
        'doc_type' => $docType,
        'review_url' => $GLOBALS['webroot']
            . '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?id=' . $pendingId,
    ],
]);
