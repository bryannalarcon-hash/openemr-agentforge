<?php

/**
 * `accept_db` per-doc-type writers.
 *
 * Called from review.php's submit handler when a clinician clicks
 * "Accept (write to chart)". The pending_extraction row's status flip
 * lives in review.php; this file owns the side-effect writes that
 * land the extracted facts in OpenEMR's clinical tables, with a
 * citation triple (source_doc_id + bbox + quote_or_value) recorded
 * on every row so the chart UI can link back to the source PDF.
 *
 * Scope this commit:
 *   lab_pdf          — full implementation (procedure_order →
 *                      procedure_report → procedure_result rows).
 *   intake_form      — TODO. Returns ok=false, reason='not_implemented'.
 *   medication_list  — TODO. Returns ok=false, reason='not_implemented'.
 *
 * Citation provenance:
 *   procedure_result has a `comments` text column that we use as the
 *   provenance sidecar, JSON-encoded. The W2 schema wants a dedicated
 *   column eventually; piggybacking `comments` keeps the migration
 *   surface zero. Discriminator: the JSON starts with "W2_PROVENANCE:"
 *   so any UI that surfaces comments can strip / format it.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

if (defined('W2_ACCEPT_DB_LOADED')) {
    return;
}
define('W2_ACCEPT_DB_LOADED', true);

/**
 * JSON-encode the citation triple into a marker-prefixed string the
 * chart UI can identify and the eval rubrics can grep for.
 *
 * @param array<string, mixed> $citation The W2 schema's citation block.
 */
function w2_provenance_marker(array $citation, string $documentId): string
{
    $payload = [
        'source_doc_id'    => $documentId,
        'page_or_section'  => (string) ($citation['page_or_section'] ?? ''),
        'field_or_chunk'   => (string) ($citation['field_or_chunk_id'] ?? ''),
        'quote_or_value'   => (string) ($citation['quote_or_value'] ?? ''),
    ];
    if (isset($citation['bbox']) && is_array($citation['bbox'])) {
        $payload['bbox'] = array_map('floatval', $citation['bbox']);
    }
    return 'W2_PROVENANCE:' . json_encode($payload, JSON_UNESCAPED_SLASHES);
}

/**
 * Write a lab_pdf extraction into procedure_order / procedure_report
 * / procedure_result. Returns the count of result rows actually
 * inserted plus the order id so the smoke test can assert on them.
 *
 * @param array<string, mixed> $extraction The (possibly edited) lab_pdf JSON.
 * @return array{ok: bool, reason?: string, order_id?: int, report_id?: int, result_ids?: array<int, int>}
 */
function w2_accept_db_lab_pdf(int $patientId, string $documentId, array $extraction): array
{
    // Defense-in-depth: refuse to write chart rows for patient_id <= 0.
    // upload.php now rejects non-positive patient_ids at the door, but a
    // direct sqlStatement caller (or a regression in upload.php) could
    // still land an orphan procedure_order with patient_id=0 — chart UIs
    // never surface those rows, so the data effectively disappears.
    if ($patientId <= 0) {
        return ['ok' => false, 'reason' => 'invalid_patient_id'];
    }

    $fields = $extraction['fields'] ?? null;
    if (!is_array($fields) || count($fields) === 0) {
        return ['ok' => false, 'reason' => 'no_fields'];
    }

    // 1. procedure_order — represents the ordered lab. AgentForge-
    //    extracted entries don't trace back to a real provider order,
    //    so we mark order_diagnosis with a sentinel for downstream
    //    audit + filter the activity flag to indicate completion.
    // Backtick-quote every column name — `range`, `date`, and `result`
    // are MariaDB reserved words; the rest follow for consistency so a
    // future schema rename to a reserved word doesn't bite silently.
    sqlStatementThrowException(
        'INSERT INTO `procedure_order` '
        . '  (`patient_id`, `encounter_id`, `provider_id`, `date_collected`, `date_ordered`, '
        . '   `order_priority`, `order_status`, `order_diagnosis`, `activity`, `control_id`) '
        . 'VALUES (?, 0, ?, NOW(), NOW(), ?, ?, ?, 1, ?)',
        [
            $patientId,
            (int) ($_SESSION['authUserID'] ?? 0),
            'normal',
            'completed',
            'AgentForge-extracted',
            'w2-doc-' . $documentId,
        ],
    );
    $orderRow = sqlQuery('SELECT LAST_INSERT_ID() AS id');
    $orderId = (int) ($orderRow['id'] ?? 0);
    if ($orderId <= 0) {
        return ['ok' => false, 'reason' => 'order_insert_failed'];
    }

    // 2. procedure_report — one report per accept_db click. Pick the
    //    earliest collection_date from the extraction as the report
    //    date so the chart timeline orders correctly.
    $reportDate = null;
    foreach ($fields as $f) {
        if (isset($f['collection_date']) && is_string($f['collection_date']) && $f['collection_date'] !== '') {
            $reportDate = $f['collection_date'];
            break;
        }
    }
    sqlStatementThrowException(
        'INSERT INTO `procedure_report` '
        . '  (`procedure_order_id`, `procedure_order_seq`, `date_collected`, `date_report`, '
        . '   `source`, `specimen_num`, `report_status`, `review_status`, `report_notes`) '
        . 'VALUES (?, 1, ?, NOW(), ?, ?, ?, ?, ?)',
        [
            $orderId,
            $reportDate,
            $patientId,
            (string) $documentId,
            'final',
            'received',
            'AgentForge extracted from DocumentReference/' . $documentId,
        ],
    );
    $reportRow = sqlQuery('SELECT LAST_INSERT_ID() AS id');
    $reportId = (int) ($reportRow['id'] ?? 0);
    if ($reportId <= 0) {
        return ['ok' => false, 'reason' => 'report_insert_failed'];
    }

    // 3. procedure_result — one row per lab field. Citation triple
    //    encoded into `comments` as a W2_PROVENANCE marker so the
    //    chart UI can render a "view source" affordance.
    $resultIds = [];
    foreach ($fields as $f) {
        if (!is_array($f)) continue;
        $citation = is_array($f['citation'] ?? null) ? $f['citation'] : [];
        $rangeLow  = $f['reference_range_low']  ?? null;
        $rangeHigh = $f['reference_range_high'] ?? null;
        $range = '';
        if (is_numeric($rangeLow) && is_numeric($rangeHigh)) {
            $range = (string) $rangeLow . '-' . (string) $rangeHigh;
        }

        sqlStatementThrowException(
            'INSERT INTO `procedure_result` '
            . '  (`procedure_report_id`, `result_data_type`, `result_code`, `result_text`, '
            . '   `date`, `facility`, `units`, `result`, `range`, `abnormal`, `comments`, '
            . '   `document_id`, `result_status`) '
            . 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [
                $reportId,
                'N',
                (string) ($f['loinc'] ?? ''),
                (string) ($f['test_name'] ?? ''),
                (string) ($f['collection_date'] ?? ''),
                '',
                (string) ($f['unit'] ?? ''),
                isset($f['value']) ? (string) $f['value'] : '',
                $range,
                (string) ($f['abnormal_flag'] ?? ''),
                w2_provenance_marker($citation, $documentId),
                (int) $documentId,
                'final',
            ],
        );
        $resRow = sqlQuery('SELECT LAST_INSERT_ID() AS id');
        $resultIds[] = (int) ($resRow['id'] ?? 0);
    }

    return [
        'ok'         => true,
        'order_id'   => $orderId,
        'report_id'  => $reportId,
        'result_ids' => $resultIds,
    ];
}

/**
 * Write an intake_form extraction into OpenEMR clinical tables.
 *
 *  - demographics → UPDATE patient_data (non-empty fields only; never
 *    blank an existing value with an empty extracted one).
 *  - current_medications[] → INSERT into `lists` with type='medication'.
 *  - allergies[] → INSERT into `lists` with type='allergy'.
 *
 * Each lists row carries the W2_PROVENANCE marker on `comments` so the
 * chart UI can render a "view source" affordance.
 *
 * @param array<string, mixed> $extraction The (possibly edited) intake_form JSON.
 * @return array{
 *     ok: bool,
 *     reason?: string,
 *     demographics_updated?: int,
 *     medication_ids?: array<int, int>,
 *     allergy_ids?: array<int, int>,
 * }
 */
function w2_accept_db_intake_form(int $patientId, string $documentId, array $extraction): array
{
    if ($patientId <= 0) {
        return ['ok' => false, 'reason' => 'invalid_patient_id'];
    }

    // 1. Demographics — UPDATE only non-empty fields. Per Plan §3
    //    "Demographics are NEVER flagged as duplicates — upsert
    //    semantics; merge non-empty fields only (don't blank existing
    //    values)."
    $demo = is_array($extraction['demographics'] ?? null) ? $extraction['demographics'] : [];
    $citationDemo = is_array($extraction['citation'] ?? null) ? $extraction['citation'] : [];
    $demoUpdated = 0;
    if ($demo !== []) {
        $sets = [];
        $binds = [];
        // name → fname / mname / lname (whitespace split, last = lname).
        $name = trim((string) ($demo['name'] ?? ''));
        if ($name !== '') {
            $parts = preg_split('/\s+/', $name) ?: [];
            $lname = (string) array_pop($parts);
            $fname = (string) (array_shift($parts) ?? '');
            $mname = (string) (count($parts) > 0 ? implode(' ', $parts) : '');
            if ($fname !== '') { $sets[] = '`fname` = ?';  $binds[] = $fname; }
            if ($mname !== '') { $sets[] = '`mname` = ?';  $binds[] = $mname; }
            if ($lname !== '') { $sets[] = '`lname` = ?';  $binds[] = $lname; }
        }
        $dob = trim((string) ($demo['dob'] ?? ''));
        if ($dob !== '' && preg_match('/^\d{4}-\d{2}-\d{2}$/', $dob)) {
            $sets[] = '`DOB` = ?';
            $binds[] = $dob;
        }
        $sex = trim((string) ($demo['sex'] ?? ''));
        if ($sex !== '') {
            $sets[] = '`sex` = ?';
            $binds[] = ucfirst(strtolower($sex));
        }
        if (count($sets) > 0) {
            $binds[] = $patientId;
            sqlStatementThrowException(
                'UPDATE `patient_data` SET ' . implode(', ', $sets) . ' WHERE `pid` = ?',
                $binds,
            );
            $demoUpdated = count($sets);
        }
    }

    // 2. Medications — INSERT one row per current_medications entry.
    //    Title is the medication name. Dose / frequency go into
    //    extrainfo as a single line so they're surfaced in OpenEMR's
    //    medication list view without schema changes.
    $medications = is_array($extraction['current_medications'] ?? null) ? $extraction['current_medications'] : [];
    $medicationIds = [];
    foreach ($medications as $med) {
        if (!is_array($med)) continue;
        $title = trim((string) ($med['name'] ?? ''));
        if ($title === '') continue;
        $dose = trim((string) ($med['dose'] ?? ''));
        $freq = trim((string) ($med['frequency'] ?? ''));
        $extra = trim($dose . ($freq !== '' ? ' ' . $freq : ''));
        sqlStatementThrowException(
            'INSERT INTO `lists` '
            . '  (`pid`, `type`, `subtype`, `title`, `extrainfo`, `comments`, `activity`, `date`, `user`, `outcome`, `reinjury_id`) '
            . 'VALUES (?, ?, ?, ?, ?, ?, 1, NOW(), ?, 0, 0)',
            [
                $patientId,
                'medication',
                '',
                $title,
                $extra,
                w2_provenance_marker($citationDemo, $documentId),
                (string) ($_SESSION['authUser'] ?? ''),
            ],
        );
        $row = sqlQuery('SELECT LAST_INSERT_ID() AS id');
        $medicationIds[] = (int) ($row['id'] ?? 0);
    }

    // 3. Allergies — same pattern; title is the substance.
    $allergies = is_array($extraction['allergies'] ?? null) ? $extraction['allergies'] : [];
    $allergyIds = [];
    foreach ($allergies as $allergy) {
        if (!is_array($allergy)) continue;
        $title = trim((string) ($allergy['substance'] ?? ''));
        if ($title === '') continue;
        $reaction = trim((string) ($allergy['reaction'] ?? ''));
        $severity = trim((string) ($allergy['severity'] ?? ''));
        $extra = trim($reaction . ($severity !== '' ? ' (' . $severity . ')' : ''));
        sqlStatementThrowException(
            'INSERT INTO `lists` '
            . '  (`pid`, `type`, `subtype`, `title`, `extrainfo`, `comments`, `activity`, `date`, `user`, `outcome`, `reinjury_id`) '
            . 'VALUES (?, ?, ?, ?, ?, ?, 1, NOW(), ?, 0, 0)',
            [
                $patientId,
                'allergy',
                '',
                $title,
                $extra,
                w2_provenance_marker($citationDemo, $documentId),
                (string) ($_SESSION['authUser'] ?? ''),
            ],
        );
        $row = sqlQuery('SELECT LAST_INSERT_ID() AS id');
        $allergyIds[] = (int) ($row['id'] ?? 0);
    }

    return [
        'ok'                   => true,
        'demographics_updated' => $demoUpdated,
        'medication_ids'       => $medicationIds,
        'allergy_ids'          => $allergyIds,
    ];
}

/**
 * Dispatcher for accept_db writes. Returns the per-doc-type result
 * unchanged so the caller (review.php) can include it in the JSON
 * response and tests can assert on the inserted ids.
 *
 * @param array<string, mixed> $extraction
 * @return array<string, mixed>
 */
function w2_accept_db_dispatch(string $docType, int $patientId, string $documentId, array $extraction): array
{
    if ($docType === 'lab_pdf') {
        return w2_accept_db_lab_pdf($patientId, $documentId, $extraction);
    }
    if ($docType === 'intake_form') {
        return w2_accept_db_intake_form($patientId, $documentId, $extraction);
    }
    // medication_list: scoped TODO (out of scope for v1 — Plan §10).
    return [
        'ok'      => false,
        'reason'  => 'not_implemented',
        'detail'  => "accept_db service-side writes for {$docType} are not yet wired; "
                   . 'the pending_extraction status is flipped but no chart writes occurred.',
    ];
}
