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
