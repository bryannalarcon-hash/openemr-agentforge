<?php

/**
 * W2 document upload entry point.
 *
 * Accepts a multipart upload (file + patient_id + doc_type [+ conversation_id]),
 * persists the file via library/documents.php addNewDocument(), inserts a
 * pending_extraction row with status='pending', and returns JSON with the
 * pending_extraction id + URL of the review screen.
 *
 * Always emits JSON. We buffer + suppress any HTML accidentally produced
 * during bootstrap (warnings, session start, menu rendering) so the
 * client never sees stray text. Fatal errors become a JSON 500.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

// Hide any preamble (warnings, banners) from globals.php bootstrap so the
// response stays parseable JSON even when something incidental writes to
// stdout. Buffer is captured + discarded; real output is one json_encode
// call below.
ob_start();

// Ensure exceptions / fatal errors emit JSON instead of an HTML error page.
register_shutdown_function(function (): void {
    $err = error_get_last();
    if ($err !== null && in_array($err['type'], [E_ERROR, E_PARSE, E_CORE_ERROR, E_COMPILE_ERROR], true)) {
        // Discard any partial HTML produced before the fatal.
        while (ob_get_level() > 0) {
            ob_end_clean();
        }
        if (!headers_sent()) {
            header('content-type: application/json; charset=utf-8');
            http_response_code(500);
        }
        echo json_encode([
            'status' => 'error',
            'error' => 'fatal',
            'detail' => $err['message'] ?? 'unknown',
        ]);
    }
});

set_error_handler(function (int $severity, string $message, string $file, int $line): bool {
    // Treat warnings/notices as recoverable; let them flow into the OB buffer
    // we discard before sending the JSON response. Throw on errors only.
    if (!(error_reporting() & $severity)) {
        return false;
    }
    if ($severity === E_USER_ERROR || $severity === E_RECOVERABLE_ERROR) {
        throw new ErrorException($message, 0, $severity, $file, $line);
    }
    return true;
});

require_once __DIR__ . '/../../../../globals.php';
require_once __DIR__ . '/../../../../../library/documents.php';
require_once __DIR__ . '/agent_bridge.php';
require_once __DIR__ . '/dup_check.php';

use OpenEMR\Common\Csrf\CsrfUtils;
use OpenEMR\Common\Session\SessionWrapperFactory;

/**
 * Send a JSON response and terminate. Discards any buffered preamble.
 */
function w2_respond(int $status, array $body): void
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

/**
 * Read csrf_private_key from whichever session storage is available —
 * mirrors tab.php::copilotCsrfPrivateKey so verifyCsrfToken pairs against
 * the same secret tab.php used at mint-time.
 */
function copilot_csrf_private_key(): string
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
        }
    }
    return (string) ($_SESSION['csrf_private_key'] ?? '');
}

function copilot_verify_csrf_token(string $token): bool
{
    if ($token === '') {
        return false;
    }
    $key = copilot_csrf_private_key();
    if ($key === '') {
        return false;
    }
    $expected = substr(hash_hmac('sha256', 'default', $key), 0, 40);
    return hash_equals($expected, $token);
}

function copilot_session_authuser_id(?\Symfony\Component\HttpFoundation\Session\SessionInterface $session): int
{
    if ($session !== null) {
        $v = $session->get('authUserID');
        if ($v !== null && $v !== '') {
            return (int) $v;
        }
    }
    return (int) ($_SESSION['authUserID'] ?? 0);
}

try {
    if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
        w2_respond(405, ['status' => 'error', 'error' => 'method_not_allowed']);
    }

    // CSRF — accept either the standard token field or the X-CSRF-Token header
    // (the chat panel posts via fetch with the header form). We verify
    // against the same csrf_private_key that tab.php uses to mint
    // window.__COPILOT_CSRF_TOKEN__ — see copilot_csrf_private_key()
    // below. This handles both the modern fork (Symfony wrapped session)
    // and the deployed openemr/openemr:latest image, whose
    // SessionWrapperFactory has no getActiveSession(): for that image
    // copilot_csrf_private_key() falls back to bare $_SESSION, which is
    // also what the image's own CsrfUtils backs onto.
    $csrfToken = (string) ($_POST['csrf_token_form'] ?? ($_SERVER['HTTP_X_CSRF_TOKEN'] ?? ''));
    if (!copilot_verify_csrf_token($csrfToken)) {
        w2_respond(403, ['status' => 'error', 'error' => 'csrf']);
    }
    // Resolve the wrapped session if available — used downstream for
    // authUserID lookup. May be null on the older image; that's fine.
    $session = null;
    $factory = SessionWrapperFactory::getInstance();
    if (method_exists($factory, 'getActiveSession')) {
        $session = $factory->getActiveSession();
    }

    $patientIdRaw = isset($_POST['patient_id']) ? (string) $_POST['patient_id'] : '';
    $docType = isset($_POST['doc_type']) ? (string) $_POST['doc_type'] : '';
    $conversationId = isset($_POST['conversation_id']) ? (string) $_POST['conversation_id'] : null;

    $allowedDocTypes = ['lab_pdf', 'intake_form', 'medication_list'];

    // patient_id MUST be a positive integer string. Reject anything else
    // explicitly — silent (int) coercion previously turned a UUID into 0
    // and orphaned the upload to patient_id=0 (see plan_upload_audit_v1
    // §5 "Bug summary"). ctype_digit + > 0 catches "", "abc", UUIDs,
    // floats like "2.5", negatives, and the literal "0".
    if (!ctype_digit($patientIdRaw) || (int) $patientIdRaw <= 0) {
        w2_respond(400, ['status' => 'error', 'error' => 'invalid_patient_id']);
    }
    if (!in_array($docType, $allowedDocTypes, true)) {
        w2_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
    }
    $patientId = $patientIdRaw;

    if (!isset($_FILES['file']) || !is_array($_FILES['file']) || ($_FILES['file']['error'] ?? -1) !== UPLOAD_ERR_OK) {
        w2_respond(400, ['status' => 'error', 'error' => 'no_file']);
    }

    $tmpPath  = (string) $_FILES['file']['tmp_name'];
    $origName = (string) $_FILES['file']['name'];
    $mime     = (string) ($_FILES['file']['type'] ?? 'application/octet-stream');
    $size     = (int)    ($_FILES['file']['size'] ?? 0);

    // Slurp the bytes BEFORE addNewDocument runs — addNewDocument moves
    // the temp file into OpenEMR's documents tree and the original
    // tmp_name is gone afterwards. We need the bytes to forward to the
    // agent /extract endpoint (PHP is in-container, agent is on the host;
    // they don't share a filesystem, so file_path can't cross).
    $pdfBytes = '';
    if ($size > 0 && is_readable($tmpPath)) {
        $pdfBytes = (string) (@file_get_contents($tmpPath) ?: '');
    }

    // Map our doc_type to an OpenEMR documents-category ID. Falls back to
    // category 1 ("Categories" root) if the named category isn't present.
    $categoryName = match ($docType) {
        'lab_pdf' => 'Lab Report',
        'intake_form' => 'Patient Information',
        'medication_list' => 'Medical Record',
        default => 'Patient Information',
    };
    $categoryId = (int) (document_category_to_id($categoryName) ?: 1);

    // Correct addNewDocument signature (per library/documents.php:43):
    //   ($name, $type, $tmp_name, $error, $size, $owner='',
    //    $patient_id_or_simple_directory='00', $category_id='1',
    //    $higher_level_path='', $path_depth='1', $skip_acl_check=false)
    // Returns: ["doc_id" => int, "url" => string, "name" => string] or false.
    //
    // Resolve $owner via copilot_session_authuser_id() so it works on the
    // older deployed openemr image (no wrapped session) and the modern
    // fork. addNewDocument's internal empty-owner branch calls
    // SessionWrapperFactory::getInstance()->getActiveSession() unguarded
    // — passing a non-empty owner short-circuits that branch entirely.
    $owner = copilot_session_authuser_id($session);
    if ($owner === 0) {
        // Last resort: pin to admin (id=1) so the document still persists
        // rather than 500'ing. pending_extraction.reviewer_id is set
        // separately at the review step, so this audit slot stays accurate.
        $owner = 1;
    }
    $stored = addNewDocument(
        $origName,
        $mime,
        $tmpPath,
        UPLOAD_ERR_OK,
        $size,
        $owner,
        (int) $patientId,
        $categoryId,
    );
    if (!is_array($stored) || empty($stored['doc_id'])) {
        w2_respond(500, ['status' => 'error', 'error' => 'persist_failed']);
    }

    $docId = (int) $stored['doc_id'];

    // Group D file-level dup detection. Read the freshly-stored row's
    // sha3-512 hash and compare against any other doc the same patient
    // already has. Plan §6 Group D / N3.a.
    $dupCheck = ['file' => null];
    $hashRow = sqlQuery('SELECT hash FROM documents WHERE id = ?', [$docId]);
    $docHash = (is_array($hashRow) && isset($hashRow['hash'])) ? (string) $hashRow['hash'] : '';
    if ($docHash !== '') {
        $fileDup = w2_dup_check_file((int) $patientId, $docId, $docHash);
        if ($fileDup !== null) {
            $dupCheck['file'] = $fileDup;
        }
    }

    // Ensure the pending_extraction table exists. The DDL lives in
    // agent/scripts/sql/pending-extraction-init.sql for ops to apply
    // explicitly; this CREATE TABLE IF NOT EXISTS is the self-healing
    // path so no manual migration is required for local dev.
    //
    // Idempotent + cheap (MySQL/MariaDB short-circuit when the table
    // exists). We use sqlStatementThrowException so any DDL failure is
    // catchable rather than printed as HTML to stdout via OpenEMR's
    // default error output.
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
        . " extraction_tier VARCHAR(16) NOT NULL DEFAULT 'vlm',"
        . ' reviewer_id INT UNSIGNED NULL,'
        . ' reviewed_at DATETIME NULL,'
        . ' created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,'
        . ' updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,'
        . ' UNIQUE KEY uniq_pending_document (document_id),'
        . ' KEY idx_pending_patient (patient_id),'
        . ' KEY idx_pending_status (status)'
        . ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci',
    );

    // Self-heal: existing tables created before the extraction_tier
    // column landed need to be ALTERed in place. IF NOT EXISTS lets
    // re-runs be idempotent on MariaDB 10.4+; older deploys would
    // need a manual migration but we never shipped one.
    try {
        sqlStatementThrowException(
            "ALTER TABLE pending_extraction "
            . "ADD COLUMN IF NOT EXISTS extraction_tier VARCHAR(16) NOT NULL DEFAULT 'vlm'",
        );
    } catch (\Throwable $e) {
        // ALTER fails on rare MariaDB versions that don't support
        // IF NOT EXISTS — safe to ignore here; the CREATE TABLE above
        // covers fresh installs.
        error_log('pending_extraction ALTER skipped: ' . $e->getMessage());
    }

    // Insert pending_extraction row. sqlStatementThrowException + a
    // separate fetch of LAST_INSERT_ID() so SQL failures throw cleanly
    // into our outer try/catch instead of printing HTML and returning false.
    //
    // We deliberately DO NOT use raw `SELECT LAST_INSERT_ID()` here —
    // OpenEMR's audit engine inserts an audit_master row immediately
    // after every audited write, so connection-scoped LAST_INSERT_ID()
    // returns the audit row's id (e.g. 57103), not the pending_extraction
    // id we just inserted. The downstream review.php?id=… then 404s on
    // the wrong id. sqlGetLastInsertId() reads the audit-aware
    // OEGlobalsBag('lastidado') slot which the audit engine sets *before*
    // its audit insert, and so reflects the user's INSERT.
    // Fallback: look up the row by document_id (UNIQUE) so a missing
    // audit-aware helper never silently returns 0.
    sqlStatementThrowException(
        'INSERT INTO pending_extraction '
        . '  (document_id, patient_id, doc_type, status, conversation_id) '
        . 'VALUES (?, ?, ?, ?, ?)',
        [(string) $docId, (int) $patientId, $docType, 'pending', $conversationId],
    );
    $pendingId = (int) sqlGetLastInsertId();
    if ($pendingId <= 0) {
        $row = sqlQuery(
            'SELECT id FROM pending_extraction WHERE document_id = ? ORDER BY id DESC LIMIT 1',
            [(string) $docId],
        );
        $pendingId = (int) ($row['id'] ?? 0);
    }
    if ($pendingId <= 0) {
        w2_respond(500, ['status' => 'error', 'error' => 'pending_row_insert_failed']);
    }

    // Synchronously call the agent's /extract endpoint with the file
    // bytes. On success we persist the structured JSON into
    // pending_extraction.extraction_json so the review modal renders
    // multi-row fields instead of the empty placeholder template. The
    // call is best-effort — agent unavailability degrades to the empty
    // template (manual entry path) rather than failing the upload.
    $extractMeta = [
        'attempted'         => false,
        'ok'                => false,
        'validation_errors' => 0,
    ];
    if ($pdfBytes !== '') {
        $extractMeta['attempted'] = true;
        // Smoke tests can ask for the stub extractor by sending the
        // X-W2-Extract-Mode header AND providing the cleanup token (the
        // same gate w2-test-cleanup.php uses). The agent's separate
        // EXTRACT_TEST_OVERRIDE gate means a token-less request can
        // never reach the stub, but we double-gate here so an attacker
        // who knows the agent header can't bypass the production VLM
        // without also knowing the local-only test token.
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
            in_array($clientMode, ['stub', 'fail', 'non_json'], true)
            && $expectedTestToken !== ''
            && hash_equals($expectedTestToken, (string) $presentedTestToken)
        ) {
            $extractMode = $clientMode;
        }
        $extracted = w2_agent_extract_pdf(
            (string) $patientId,
            $docType,
            (string) $docId,
            $conversationId,
            $pdfBytes,
            $extractMode,
            $mime,
        );
        // Surface a 415-style friendly error to the user when the agent
        // rejects the bytes as an unsupported content type. The upload
        // itself succeeded (file is on disk + pending_extraction row
        // exists), so we still return ok and let the review modal show
        // an empty template — but we attach a `warning` block so
        // panel.js can render a toast about the unsupported file type.
        if (isset($extracted['ok']) && $extracted['ok'] === false
            && ($extracted['reason'] ?? '') === 'unsupported_content_type') {
            $extractMeta['warning'] = [
                'kind'    => 'unsupported_content_type',
                'detail'  => (string) ($extracted['detail'] ?? ''),
                'detected'=> (string) ($extracted['detected'] ?? ''),
            ];
        } elseif (
            isset($extracted['ok']) && $extracted['ok'] === false
        ) {
            // Any non-415 extraction failure (agent_error, agent_unconfigured,
            // no_auth_user, http 5xx, extraction_failed). Previously we silently
            // no-op'd the extraction_json update and the user saw a blank review
            // form with no explanation. Now we surface a warning. When
            // agent_bridge supplied a specific detail (e.g. the model's
            // "LLM returned non-JSON content" validation error), prefer that
            // — it's the actual diagnostic info. Generic strings only as fallback.
            $reason = (string) ($extracted['reason'] ?? 'agent_error');
            $bridgeDetail = isset($extracted['detail']) && is_string($extracted['detail'])
                ? trim($extracted['detail'])
                : '';
            if ($bridgeDetail !== '') {
                $detail = $bridgeDetail;
            } elseif ($reason === 'agent_unconfigured') {
                $detail = 'Agent service not configured (missing AGENT_HMAC_SECRET).';
            } elseif ($reason === 'no_auth_user') {
                $detail = 'Could not resolve the active user; reload the page and retry.';
            } else {
                $detail = 'Automatic extraction failed for this file. You can still review and accept manually.';
            }
            $extractMeta['warning'] = [
                'kind'    => 'extraction_failed',
                'reason'  => $reason,
                'detail'  => $detail,
                'http_status' => isset($extracted['http_status']) ? (int) $extracted['http_status'] : 0,
                'validation_errors' => is_array($extracted['validation_errors'] ?? null)
                    ? array_values(array_filter(array_map('strval', $extracted['validation_errors'])))
                    : [],
            ];
            // Even on failure, propagate any tokens the model already
            // consumed — Anthropic charges for input on non-JSON output.
            $extractMeta['tokens_in']  = (int) ($extracted['tokens_in']  ?? 0);
            $extractMeta['tokens_out'] = (int) ($extracted['tokens_out'] ?? 0);
        } elseif (
            isset($extracted['ok']) && $extracted['ok'] === true
            && ($extracted['extraction_json'] ?? null) === null
        ) {
            // Defense-in-depth: agent_bridge SHOULD already classify
            // null extraction_json as ok=false (extraction_failed
            // reason) but if it doesn't (e.g., a future regression),
            // catch it here so the user still gets a toast instead of
            // a silent empty form. Captured 2026-05-07 — the original
            // bug shape was exactly this fallthrough.
            $extractMeta['warning'] = [
                'kind'   => 'extraction_failed',
                'reason' => 'no_json_content',
                'detail' => 'Automatic extraction returned no parseable content for this document.',
            ];
        } elseif (
            isset($extracted['ok']) && $extracted['ok'] === true
            && ($extracted['extraction_json'] ?? null) !== null
        ) {
            $encoded = json_encode($extracted['extraction_json']);
            if (is_string($encoded)) {
                $tier = (string) ($extracted['tier'] ?? 'vlm');
                if (!in_array($tier, ['vlm', 'stub', 'session', 'db'], true)) {
                    $tier = 'vlm';
                }
                sqlStatementThrowException(
                    'UPDATE pending_extraction SET extraction_json = ?, extraction_tier = ? WHERE id = ?',
                    [$encoded, $tier, $pendingId],
                );
                $extractMeta['ok'] = true;
                $extractMeta['validation_errors'] = count($extracted['validation_errors'] ?? []);
                $extractMeta['tier'] = $tier;
                $extractMeta['tokens_in']  = (int) ($extracted['tokens_in']  ?? 0);
                $extractMeta['tokens_out'] = (int) ($extracted['tokens_out'] ?? 0);

                // Detect "valid-shape but empty" extractions that real
                // Anthropic returns when it can't extract anything
                // useful. Schema validation passes (empty arrays are
                // allowed), but the user sees blank forms and assumes
                // the upload broke. Surface a warning so panel.js can
                // include the filename in its end-of-batch summary
                // toast. extraction_json IS still stored — the user
                // can review and enter manually if they want.
                if (w2_extraction_is_empty($encoded)) {
                    $extractMeta['warning'] = [
                        'kind'   => 'extraction_failed',
                        'reason' => 'empty_extraction',
                        'detail' => 'Automatic extraction returned no fields for this document.',
                    ];
                }

                // Plan §6 Group D content-level: run the per-field /
                // per-row dup check against the structured JSON so
                // review.php can render banners + per-row chips on the
                // form. Out-of-scope for medication_list (Plan §10).
                if (is_array($extracted['extraction_json'] ?? null)) {
                    $contentDup = w2_dup_check_extraction(
                        (int) $patientId,
                        $docType,
                        (array) $extracted['extraction_json'],
                    );
                    foreach ($contentDup as $k => $v) {
                        $dupCheck[$k] = $v;
                    }
                }
            }
        }
    }

    $reviewUrl = ($GLOBALS['webroot'] ?? '')
        . '/interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php?id='
        . $pendingId;

    w2_respond(200, [
        'status' => 'ok',
        'data' => [
            'pending_id'  => $pendingId,
            'document_id' => (string) $docId,
            'doc_type'    => $docType,
            // Original filename ($_FILES['file']['name'] captured at line 115).
            // panel.js threads this through to chat.ts so citation chips
            // can display the user's filename instead of an internal locator.
            // Plan §6 Group B Δ6.
            'name'        => $origName,
            'review_url'  => $reviewUrl,
            'extract'     => $extractMeta,
            // Plan §6 Group D / N3. `file` is populated when the same
            // sha3-512 bytes already exist on this patient's chart;
            // `fields` will be added in the content-level pass (deferred).
            'dup_check'   => $dupCheck,
        ],
    ]);
} catch (\Throwable $e) {
    // file:line in the detail makes diagnosing the next surprise much
    // faster — without it, the panel's error toast just shows the bare
    // exception message and we can't tell which call threw.
    error_log(sprintf(
        '[copilot upload] %s at %s:%d — %s',
        $e::class,
        $e->getFile(),
        $e->getLine(),
        $e->getMessage()
    ));
    w2_respond(500, [
        'status' => 'error',
        'error' => 'unhandled',
        'detail' => sprintf('%s at %s:%d — %s', $e::class, basename($e->getFile()), $e->getLine(), $e->getMessage()),
    ]);
}
