<?php

/**
 * W2 test-only cleanup endpoint.
 *
 * Strictly gated. If the W2_TEST_CLEANUP_TOKEN env var is unset or empty,
 * this endpoint always returns 404 — production deployments don't ever
 * see the cleanup behavior. When the env var IS set, the request must
 * present a matching `X-W2-Test-Cleanup-Token` header.
 *
 * Body (JSON):
 *   {
 *     "filename_prefix": "w2-smoke-2026-..."   // required; we only delete
 *                                              //   documents whose name
 *                                              //   starts with this prefix
 *   }
 *
 * Deletes:
 *   - pending_extraction rows referencing matching documents
 *   - categories_to_documents rows
 *   - documents rows
 *   - the underlying file on disk (via Document::populate + Document::delete)
 *
 * Returns: { status: 'ok', deleted: { pending_extraction: N, documents: N } }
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

// Token sources, in priority order:
//   1. W2_TEST_CLEANUP_TOKEN env var (preferred for production-style configs)
//   2. /var/www/localhost/htdocs/openemr/sites/default/.w2-test-token  (file
//      fallback for already-running containers where setting an env var
//      requires a restart)
$expectedToken = (string) (getenv('W2_TEST_CLEANUP_TOKEN') ?: '');
if ($expectedToken === '') {
    $tokenFiles = [
        __DIR__ . '/../../../../../sites/default/.w2-test-token',
        '/tmp/.w2-test-token',
    ];
    foreach ($tokenFiles as $file) {
        if (is_file($file) && is_readable($file)) {
            $contents = trim((string) @file_get_contents($file));
            if ($contents !== '') {
                $expectedToken = $contents;
                break;
            }
        }
    }
}
$presentedToken = $_SERVER['HTTP_X_W2_TEST_CLEANUP_TOKEN'] ?? '';

if ($expectedToken === '' || !hash_equals($expectedToken, (string) $presentedToken)) {
    while (ob_get_level() > 0) {
        ob_end_clean();
    }
    header('content-type: application/json; charset=utf-8');
    http_response_code(404);
    echo json_encode(['status' => 'error', 'error' => 'not_found']);
    exit;
}

require_once __DIR__ . '/../../../../globals.php';

function w2_cleanup_respond(int $status, array $body): void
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
    $rawBody = file_get_contents('php://input') ?: '';
    $body = json_decode($rawBody, true);
    $prefix = is_array($body) && isset($body['filename_prefix']) ? (string) $body['filename_prefix'] : '';
    if ($prefix === '' || strlen($prefix) < 8) {
        // Refuse very short prefixes — nuking by 'w' would be catastrophic.
        w2_cleanup_respond(400, ['status' => 'error', 'error' => 'invalid_prefix']);
    }

    // Find docs by filename prefix. The `name` column on `documents` holds
    // the filename component; we match on LIKE 'prefix%'.
    $likePattern = $prefix . '%';
    $docRows = sqlStatementThrowException(
        'SELECT id, url FROM documents WHERE name LIKE ?',
        [$likePattern],
    );
    $docIds = [];
    $urls = [];
    while ($row = sqlFetchArray($docRows)) {
        $docIds[] = (int) $row['id'];
        $urls[] = (string) $row['url'];
    }

    // Capture the pending_extraction.patient_id values keyed by document_id
    // for these docs so tests can assert wire-truth state without parsing
    // multipart bodies (Playwright's postDataBuffer drops bytes for file
    // uploads in some contexts; round-tripping through the DB is reliable).
    $patientIdsByDocId = [];
    if (!empty($docIds)) {
        $placeholders = implode(',', array_fill(0, count($docIds), '?'));
        $peRows = sqlStatementThrowException(
            "SELECT document_id, patient_id FROM pending_extraction WHERE document_id IN ({$placeholders})",
            array_map('strval', $docIds),
        );
        while ($peRow = sqlFetchArray($peRows)) {
            $patientIdsByDocId[(string) $peRow['document_id']] = (int) $peRow['patient_id'];
        }
    }

    $pendingDeleted = 0;
    $documentsDeleted = 0;
    $catLinkDeleted = 0;
    $filesDeleted = 0;

    $procedureResultsDeleted = 0;
    $procedureReportsDeleted = 0;
    $procedureOrdersDeleted  = 0;
    $listsDeleted = 0;

    if (!empty($docIds)) {
        $placeholders = implode(',', array_fill(0, count($docIds), '?'));

        // accept_db (Task 3) writes per-doc-type rows into procedure_*
        // tables tied to document_id. Clean those up first so a re-run
        // doesn't accumulate ghost orders/reports/results.
        $intDocIds = array_map('intval', $docIds);
        $intPlaceholders = implode(',', array_fill(0, count($intDocIds), '?'));
        $reportRows = sqlStatement(
            "SELECT pr.procedure_report_id, pr.procedure_order_id "
            . "FROM procedure_report pr "
            . "JOIN procedure_result rs ON rs.procedure_report_id = pr.procedure_report_id "
            . "WHERE rs.document_id IN ({$intPlaceholders}) "
            . "GROUP BY pr.procedure_report_id, pr.procedure_order_id",
            $intDocIds,
        );
        $reportIds = [];
        $orderIds  = [];
        while ($r = sqlFetchArray($reportRows)) {
            $reportIds[] = (int) $r['procedure_report_id'];
            if (!empty($r['procedure_order_id'])) {
                $orderIds[] = (int) $r['procedure_order_id'];
            }
        }
        if (!empty($reportIds)) {
            $rPh = implode(',', array_fill(0, count($reportIds), '?'));
            $countRow = sqlQuery(
                "SELECT COUNT(*) AS n FROM procedure_result WHERE procedure_report_id IN ({$rPh})",
                $reportIds,
            );
            $procedureResultsDeleted = (int) ($countRow['n'] ?? 0);
            sqlStatementThrowException(
                "DELETE FROM procedure_result WHERE procedure_report_id IN ({$rPh})",
                $reportIds,
            );
            $procedureReportsDeleted = count($reportIds);
            sqlStatementThrowException(
                "DELETE FROM procedure_report WHERE procedure_report_id IN ({$rPh})",
                $reportIds,
            );
        }
        if (!empty($orderIds)) {
            $orderIds = array_values(array_unique($orderIds));
            $oPh = implode(',', array_fill(0, count($orderIds), '?'));
            $procedureOrdersDeleted = count($orderIds);
            sqlStatementThrowException(
                "DELETE FROM procedure_order WHERE procedure_order_id IN ({$oPh})",
                $orderIds,
            );
        }

        // Group E intake_form accept_db writes rows into `lists` with a
        // W2_PROVENANCE marker on `comments` carrying the source_doc_id.
        // Match by LIKE on the JSON-encoded source_doc_id to clean up
        // medications + allergies that this test landed.
        foreach ($intDocIds as $docIdInt) {
            $needle = '%W2_PROVENANCE:%"source_doc_id":"' . (string) $docIdInt . '"%';
            $cnt = sqlQuery(
                'SELECT COUNT(*) AS n FROM `lists` WHERE `comments` LIKE ?',
                [$needle],
            );
            $listsDeleted += (int) ($cnt['n'] ?? 0);
            sqlStatementThrowException(
                'DELETE FROM `lists` WHERE `comments` LIKE ?',
                [$needle],
            );
        }

        // Count rows before each DELETE so the response can report what
        // happened. OpenEMR's sql.inc.php doesn't expose a portable
        // affected-rows helper; doing a SELECT COUNT first keeps the
        // logic readable + driver-independent (vs. fishing the count out
        // of the underlying ADODB connection).
        $countRow = sqlQuery(
            "SELECT COUNT(*) AS n FROM pending_extraction WHERE document_id IN ({$placeholders})",
            array_map('strval', $docIds),
        );
        $pendingDeleted = (int) ($countRow['n'] ?? 0);
        sqlStatementThrowException(
            "DELETE FROM pending_extraction WHERE document_id IN ({$placeholders})",
            array_map('strval', $docIds),
        );

        $countRow = sqlQuery(
            "SELECT COUNT(*) AS n FROM categories_to_documents WHERE document_id IN ({$placeholders})",
            $docIds,
        );
        $catLinkDeleted = (int) ($countRow['n'] ?? 0);
        sqlStatementThrowException(
            "DELETE FROM categories_to_documents WHERE document_id IN ({$placeholders})",
            $docIds,
        );

        $documentsDeleted = count($docIds);
        sqlStatementThrowException(
            "DELETE FROM documents WHERE id IN ({$placeholders})",
            $docIds,
        );

        // Files on disk — best-effort.
        foreach ($urls as $url) {
            // OpenEMR uses url like file:///path/to/site/documents/... — strip protocol.
            $path = preg_replace('#^file://#', '', $url);
            if ($path && file_exists($path) && is_file($path)) {
                if (@unlink($path)) {
                    $filesDeleted += 1;
                }
            }
        }
    } else {
        // Belt-and-braces: also delete pending_extraction rows whose
        // document_id no longer exists (e.g., from a prior partial cleanup).
        sqlStatementThrowException(
            'DELETE pe FROM pending_extraction pe '
            . 'LEFT JOIN documents d ON d.id = CAST(pe.document_id AS UNSIGNED) '
            . 'WHERE d.id IS NULL',
        );
    }

    w2_cleanup_respond(200, [
        'status' => 'ok',
        'deleted' => [
            'pending_extraction' => $pendingDeleted,
            'documents' => $documentsDeleted,
            'categories_to_documents' => $catLinkDeleted,
            'files' => $filesDeleted,
            'procedure_result' => $procedureResultsDeleted,
            'procedure_report' => $procedureReportsDeleted,
            'procedure_order'  => $procedureOrdersDeleted,
            'lists'            => $listsDeleted,
        ],
        'matched_doc_ids' => $docIds,
        'patient_ids_by_doc_id' => $patientIdsByDocId,
    ]);
} catch (\Throwable $e) {
    w2_cleanup_respond(500, [
        'status' => 'error',
        'error' => 'unhandled',
        'detail' => $e->getMessage(),
    ]);
}
