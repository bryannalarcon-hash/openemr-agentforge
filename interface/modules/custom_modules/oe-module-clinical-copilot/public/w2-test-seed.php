<?php

/**
 * W2 test-only seed endpoint.
 *
 * Token-gated identically to w2-test-cleanup.php. Lets a Playwright test
 * inject pending_extraction.extraction_json AFTER an upload, so the
 * review modal renders the multi-row / bbox-overlay paths without
 * waiting for the (currently un-wired) agent /extract pipeline.
 *
 * Body (JSON):
 *   {
 *     "pending_id":      number (required),
 *     "extraction_json": object (required, will be JSON-stringified into the row)
 *   }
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

$expectedToken = (string) (getenv('W2_TEST_CLEANUP_TOKEN') ?: '');
if ($expectedToken === '') {
    foreach ([
        __DIR__ . '/../../../../../sites/default/.w2-test-token',
        '/tmp/.w2-test-token',
    ] as $file) {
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

function w2_seed_respond(int $status, array $body): void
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
    if (!is_array($body)) {
        w2_seed_respond(400, ['status' => 'error', 'error' => 'invalid_body']);
    }

    $mode = isset($body['mode']) ? (string) $body['mode'] : 'extraction_json';

    // Plan §6 Group D follow-up: clear extraction_json on a pending row
    // so the next dup-check sees that prior upload as a "failed
    // extraction" and DOESN'T flag the user's retry as a duplicate.
    if ($mode === 'clear_extraction') {
        $pendingId = isset($body['pending_id']) ? (int) $body['pending_id'] : 0;
        if ($pendingId <= 0) {
            w2_seed_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
        }
        sqlStatementThrowException(
            'UPDATE pending_extraction SET extraction_json = NULL WHERE id = ?',
            [$pendingId],
        );
        w2_seed_respond(200, ['status' => 'ok', 'cleared' => $pendingId]);
    }

    // Plan §6 Group D content-level (Δ8): seed `procedure_result` rows
    // (via a synthetic procedure_order + procedure_report chain) for
    // tests that need pre-existing chart facts to detect overlap. The
    // resulting rows are tagged with `control_id_prefix-w2seed` so the
    // cleanup endpoint scrubs them by filename_prefix on teardown
    // (joined via document_id; seed includes a stub document so
    // cleanup catches it).
    if ($mode === 'procedure_result') {
        $patientId = isset($body['patient_id']) ? (int) $body['patient_id'] : 0;
        $controlIdPrefix = isset($body['control_id_prefix']) ? (string) $body['control_id_prefix'] : '';
        $documentId = isset($body['document_id']) ? (int) $body['document_id'] : 0;
        $fields = is_array($body['fields'] ?? null) ? $body['fields'] : [];
        if ($patientId <= 0 || $controlIdPrefix === '' || $documentId <= 0 || $fields === []) {
            w2_seed_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
        }

        sqlStatementThrowException(
            'INSERT INTO `procedure_order` '
            . '  (`patient_id`, `encounter_id`, `provider_id`, `date_collected`, `date_ordered`, '
            . '   `order_priority`, `order_status`, `order_diagnosis`, `activity`, `control_id`) '
            . 'VALUES (?, 0, 0, NOW(), NOW(), ?, ?, ?, 1, ?)',
            [
                $patientId,
                'normal',
                'completed',
                'AgentForge-test-seed',
                $controlIdPrefix . '-w2seed',
            ],
        );
        $orderRow = sqlQuery('SELECT LAST_INSERT_ID() AS id');
        $orderId = (int) ($orderRow['id'] ?? 0);

        sqlStatementThrowException(
            'INSERT INTO `procedure_report` '
            . '  (`procedure_order_id`, `procedure_order_seq`, `date_collected`, `date_report`, '
            . '   `source`, `specimen_num`, `report_status`, `review_status`, `report_notes`) '
            . 'VALUES (?, 1, NOW(), NOW(), ?, ?, ?, ?, ?)',
            [$orderId, $patientId, (string) $documentId, 'final', 'received', 'w2-test-seed'],
        );
        $reportRow = sqlQuery('SELECT LAST_INSERT_ID() AS id');
        $reportId = (int) ($reportRow['id'] ?? 0);

        $resultIds = [];
        foreach ($fields as $f) {
            if (!is_array($f)) continue;
            $loinc = (string) ($f['loinc'] ?? '');
            $value = (string) ($f['value'] ?? '');
            $units = (string) ($f['units'] ?? '');
            $date  = (string) ($f['date'] ?? date('Y-m-d'));
            sqlStatementThrowException(
                'INSERT INTO `procedure_result` '
                . '  (`procedure_report_id`, `result_data_type`, `result_code`, `result_text`, '
                . '   `date`, `facility`, `units`, `result`, `range`, `abnormal`, `comments`, '
                . '   `document_id`, `result_status`) '
                . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [$reportId, 'N', $loinc, (string) ($f['test_name'] ?? $loinc), $date, '',
                 $units, $value, '', '', 'w2-test-seed', $documentId, 'final'],
            );
            $rRow = sqlQuery('SELECT LAST_INSERT_ID() AS id');
            $resultIds[] = (int) ($rRow['id'] ?? 0);
        }

        w2_seed_respond(200, [
            'status' => 'ok',
            'seeded' => [
                'order_id'   => $orderId,
                'report_id'  => $reportId,
                'result_ids' => $resultIds,
            ],
        ]);
    }

    // Read patient_data demographics for the supplied pid. Used by the
    // name-immunity smoke to capture the chart's identity fields before
    // and after an intake_form accept_db, asserting they don't drift.
    if ($mode === 'read_demographics') {
        $pid = isset($body['patient_id']) ? (int) $body['patient_id'] : 0;
        if ($pid <= 0) {
            w2_seed_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
        }
        $row = sqlQuery(
            'SELECT pid, fname, mname, lname, DOB, sex FROM patient_data WHERE pid = ?',
            [$pid],
        );
        if (!is_array($row)) {
            w2_seed_respond(404, ['status' => 'error', 'error' => 'not_found']);
        }
        w2_seed_respond(200, [
            'status' => 'ok',
            'demographics' => [
                'pid'   => (int) $row['pid'],
                'fname' => (string) ($row['fname'] ?? ''),
                'mname' => (string) ($row['mname'] ?? ''),
                'lname' => (string) ($row['lname'] ?? ''),
                'DOB'   => (string) ($row['DOB'] ?? ''),
                'sex'   => (string) ($row['sex'] ?? ''),
            ],
        ]);
    }

    // Write/restore patient_data demographics. The name-immunity smoke
    // mutates pid=2's DOB+sex during the test (intake_form accept_db
    // legitimately overwrites those) — this mode lets the smoke restore
    // the captured originals on teardown so the seeded chart isn't
    // permanently dirtied.
    if ($mode === 'write_demographics') {
        $pid = isset($body['patient_id']) ? (int) $body['patient_id'] : 0;
        if ($pid <= 0) {
            w2_seed_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
        }
        $sets = [];
        $binds = [];
        foreach (['fname', 'mname', 'lname', 'sex'] as $col) {
            if (array_key_exists($col, $body)) {
                $sets[] = '`' . $col . '` = ?';
                $binds[] = (string) $body[$col];
            }
        }
        if (array_key_exists('DOB', $body)) {
            $sets[] = '`DOB` = ?';
            $binds[] = (string) $body['DOB'];
        }
        if ($sets === []) {
            w2_seed_respond(400, ['status' => 'error', 'error' => 'no_fields']);
        }
        $binds[] = $pid;
        sqlStatementThrowException(
            'UPDATE `patient_data` SET ' . implode(', ', $sets) . ' WHERE `pid` = ?',
            $binds,
        );
        w2_seed_respond(200, ['status' => 'ok', 'updated' => count($sets)]);
    }

    // Default mode: legacy extraction_json injection.
    $pendingId = isset($body['pending_id']) ? (int) $body['pending_id'] : 0;
    $extraction = $body['extraction_json'] ?? null;
    if ($pendingId <= 0 || !is_array($extraction)) {
        w2_seed_respond(400, ['status' => 'error', 'error' => 'invalid_input']);
    }

    sqlStatementThrowException(
        'UPDATE pending_extraction SET extraction_json = ? WHERE id = ?',
        [json_encode($extraction), $pendingId],
    );

    $row = sqlQuery('SELECT id, document_id FROM pending_extraction WHERE id = ?', [$pendingId]);
    w2_seed_respond(200, [
        'status' => 'ok',
        'updated' => [
            'pending_id'  => (int) ($row['id'] ?? 0),
            'document_id' => (string) ($row['document_id'] ?? ''),
        ],
    ]);
} catch (\Throwable $e) {
    w2_seed_respond(500, [
        'status' => 'error',
        'error' => 'unhandled',
        'detail' => $e->getMessage(),
    ]);
}
