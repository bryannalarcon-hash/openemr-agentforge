<?php

/**
 * W2 promote-existing-document endpoint.
 *
 * Companion to upload.php. Where upload.php takes a fresh multipart upload
 * and persists it via addNewDocument(), this endpoint takes a document_id
 * for a file ALREADY in OpenEMR's documents tree and promotes it into a
 * pending_extraction row + runs /extract on it. Used by callers OUTSIDE
 * the clinical-copilot panel (the standalone documents-upload page,
 * patient portal uploads, fax/sms attachments — see UPLOAD_COVERAGE.md).
 *
 * Always emits JSON. Same buffering / shutdown / CSRF discipline as
 * upload.php.
 *
 * Request shape (POST):
 *   document_id    (int, required)  — an existing OpenEMR documents.id
 *   patient_id     (int, required)  — for ACL + pending_extraction
 *   doc_type       (string, required) — one of lab_pdf|intake_form|medication_list
 *   conversation_id (string, optional) — for accept_for_conversation paths
 *   csrf_token_form OR X-CSRF-Token header
 *
 * Response (200):
 *   { status:'ok', data:{ pending_id, document_id, doc_type, review_url, extract:{...} } }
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
        echo json_encode(['status' => 'error', 'error' => 'fatal', 'detail' => $err['message'] ?? 'unknown']);
    }
});

require_once __DIR__ . '/../../../../globals.php';
require_once __DIR__ . '/../../../../../library/documents.php';
require_once __DIR__ . '/agent_bridge.php';

use OpenEMR\Common\Csrf\CsrfUtils;
use OpenEMR\Common\Session\SessionWrapperFactory;

function w2pe_respond(int $status, array $body): void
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

try {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
        w2pe_respond(405, ['status' => 'error', 'error' => 'method_not_allowed']);
    }

    $csrfToken = $_POST['csrf_token_form'] ?? ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? '');
    $session = SessionWrapperFactory::getInstance()->getActiveSession();
    if (!CsrfUtils::verifyCsrfToken((string) $csrfToken, $session)) {
        w2pe_respond(403, ['status' => 'error', 'error' => 'csrf']);
    }

    $documentId = isset($_POST['document_id']) ? (int) $_POST['document_id'] : 0;
    $patientId  = isset($_POST['patient_id']) ? (string) $_POST['patient_id'] : '';
    $docType    = isset($_POST['doc_type']) ? (string) $_POST['doc_type'] : '';
    $conversationId = isset($_POST['conversation_id']) ? (string) $_POST['conversation_id'] : null;

    $allowedDocTypes = ['lab_pdf', 'intake_form', 'medication_list'];
    if ($documentId <= 0 || $patientId === '' || !in_array($docType, $allowedDocTypes, true)) {
        w2pe_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
    }

    // Load the existing document. If the document_id doesn't resolve OR
    // the document is owned by a different patient, refuse — never let a
    // caller promote arbitrary docs through this endpoint.
    $doc = new \Document($documentId);
    if (!$doc->get_id()) {
        w2pe_respond(404, ['status' => 'error', 'error' => 'document_not_found']);
    }
    $docOwnerPid = (int) ($doc->get_foreign_id() ?: 0);
    if ($docOwnerPid !== (int) $patientId) {
        w2pe_respond(403, ['status' => 'error', 'error' => 'patient_mismatch']);
    }

    // Read the bytes — same content the agent /extract would see if this
    // document had been uploaded through the W2 path originally.
    $pdfBytes = '';
    try {
        $pdfBytes = (string) $doc->get_data();
    } catch (\Throwable $e) {
        // Fall through with empty bytes — the agent call below will skip
        // and the review modal will render the empty template.
    }
    $mime = (string) ($doc->get_mimetype() ?: 'application/octet-stream');

    // Self-heal pending_extraction (matches upload.php). Idempotent CREATE
    // TABLE IF NOT EXISTS — short-circuits when the table already exists.
    sqlStatementThrowException(
        'CREATE TABLE IF NOT EXISTS pending_extraction ('
        . ' id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,'
        . ' document_id VARCHAR(64) NOT NULL,'
        . ' patient_id INT UNSIGNED NOT NULL,'
        . " doc_type ENUM('lab_pdf','intake_form','medication_list') NOT NULL,"
        . " status ENUM('pending','accepted_db','accepted_session','denied') NOT NULL DEFAULT 'pending',"
        . ' extraction_json LONGTEXT NULL,'
        . ' edited_json LONGTEXT NULL,'
        . ' conversation_id VARCHAR(64) NULL,'
        . ' reviewer_id INT UNSIGNED NULL,'
        . ' reviewed_at DATETIME NULL,'
        . ' created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,'
        . ' updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,'
        . ' UNIQUE KEY uniq_pending_document (document_id),'
        . ' KEY idx_pending_patient (patient_id),'
        . ' KEY idx_pending_status (status)'
        . ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    );

    // If a pending_extraction already exists for this document, reuse it.
    // Otherwise insert. The unique key on document_id makes this idempotent.
    $existing = sqlQuery(
        'SELECT id FROM pending_extraction WHERE document_id = ?',
        [(string) $documentId],
    );
    if (is_array($existing) && !empty($existing['id'])) {
        $pendingId = (int) $existing['id'];
    } else {
        sqlStatementThrowException(
            'INSERT INTO pending_extraction '
            . '  (document_id, patient_id, doc_type, status, conversation_id) '
            . 'VALUES (?, ?, ?, ?, ?)',
            [(string) $documentId, (int) $patientId, $docType, 'pending', $conversationId],
        );
        $row = sqlQuery('SELECT LAST_INSERT_ID() AS id');
        $pendingId = (int) ($row['id'] ?? 0);
        if ($pendingId <= 0) {
            w2pe_respond(500, ['status' => 'error', 'error' => 'pending_row_insert_failed']);
        }
    }

    // Best-effort agent /extract. Same gate logic as upload.php so smoke
    // tests can route through the stub.
    $extractMeta = [
        'attempted'         => false,
        'ok'                => false,
        'validation_errors' => 0,
    ];
    if ($pdfBytes !== '') {
        $extractMeta['attempted'] = true;
        $extractMode = null;
        $clientMode = $_SERVER['HTTP_X_W2_EXTRACT_MODE'] ?? '';
        $presentedTestToken = $_SERVER['HTTP_X_W2_TEST_CLEANUP_TOKEN'] ?? '';
        $expectedTestToken = (string) (getenv('W2_TEST_CLEANUP_TOKEN') ?: '');
        if ($expectedTestToken === '') {
            foreach ([
                __DIR__ . '/../../../../../sites/default/.w2-test-token',
                '/tmp/.w2-test-token',
            ] as $tokFile) {
                if (is_file($tokFile) && is_readable($tokFile)) {
                    $candidate = trim((string) @file_get_contents($tokFile));
                    if ($candidate !== '') { $expectedTestToken = $candidate; break; }
                }
            }
        }
        if (
            $clientMode === 'stub'
            && $expectedTestToken !== ''
            && hash_equals($expectedTestToken, (string) $presentedTestToken)
        ) {
            $extractMode = 'stub';
        }
        $extracted = w2_agent_extract_pdf(
            (string) $patientId,
            $docType,
            (string) $documentId,
            $conversationId,
            $pdfBytes,
            $extractMode,
            $mime,
        );
        if (isset($extracted['ok']) && $extracted['ok'] === false
            && ($extracted['reason'] ?? '') === 'unsupported_content_type') {
            $extractMeta['warning'] = [
                'kind'    => 'unsupported_content_type',
                'detail'  => (string) ($extracted['detail'] ?? ''),
                'detected'=> (string) ($extracted['detected'] ?? ''),
            ];
        } elseif (
            isset($extracted['ok']) && $extracted['ok'] === true
            && ($extracted['extraction_json'] ?? null) !== null
        ) {
            $encoded = json_encode($extracted['extraction_json']);
            if (is_string($encoded)) {
                sqlStatementThrowException(
                    'UPDATE pending_extraction SET extraction_json = ? WHERE id = ?',
                    [$encoded, $pendingId],
                );
                $extractMeta['ok'] = true;
                $extractMeta['validation_errors'] = count($extracted['validation_errors'] ?? []);
            }
        }
    }

    $reviewUrl = ($GLOBALS['webroot'] ?? '')
        . '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?id='
        . $pendingId;

    w2pe_respond(200, [
        'status' => 'ok',
        'data' => [
            'pending_id'  => $pendingId,
            'document_id' => (string) $documentId,
            'doc_type'    => $docType,
            'review_url'  => $reviewUrl,
            'extract'     => $extractMeta,
        ],
    ]);
} catch (\Throwable $e) {
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    if (!headers_sent()) {
        header('content-type: application/json; charset=utf-8');
        http_response_code(500);
    }
    echo json_encode([
        'status' => 'error',
        'error' => 'exception',
        'detail' => 'Upload promotion failed; see server log.',
    ]);
    error_log('w2 upload-existing: ' . $e->getMessage());
}
