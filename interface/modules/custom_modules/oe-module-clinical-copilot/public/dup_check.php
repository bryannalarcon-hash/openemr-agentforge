<?php

/**
 * W2 duplicate-detection helpers.
 *
 * Library file (no HTTP entry point). Required from upload.php after
 * `addNewDocument()` returns to flag previously-imported files (file-level)
 * and after the agent's /extract response to flag overlapping clinical
 * data (content-level). All queries are scoped by patient_id so two
 * different patients with the same lab don't false-positive.
 *
 * Plan §6 Group D (memory-bank/plans/plan_upload_audit_v1.md). The
 * dup-check moved from the agent to PHP because the agent has no
 * MariaDB connection — only Postgres (RAG) and Redis (sessions).
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

if (defined('W2_DUP_CHECK_LOADED')) {
    return;
}
define('W2_DUP_CHECK_LOADED', true);

/**
 * Return a previous import of the same file bytes for the same patient,
 * or null. Matches on `documents.hash` (sha3-512) which OpenEMR's
 * `Document::createDocument` populates on every upload — see
 * library/classes/Document.class.php:1121.
 *
 * The current upload's row is excluded by id so the user doesn't see
 * "this file is a duplicate of itself."
 *
 * @return ?array{document_id: int, name: string, date: string}
 */
function w2_dup_check_file(int $patientId, int $currentDocId, string $hash): ?array
{
    if ($patientId <= 0 || $currentDocId <= 0 || $hash === '') {
        return null;
    }
    $row = sqlQuery(
        'SELECT id, name, `date` FROM documents '
        . 'WHERE hash = ? AND foreign_id = ? AND id != ? '
        . 'ORDER BY id DESC LIMIT 1',
        [$hash, $patientId, $currentDocId],
    );
    if (!is_array($row) || empty($row['id'])) {
        return null;
    }
    return [
        'document_id' => (int) $row['id'],
        'name'        => (string) ($row['name'] ?? ''),
        'date'        => (string) ($row['date'] ?? ''),
    ];
}
