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
 * Excludes prior uploads whose extraction_json IS NULL — those are
 * leftovers from a failed extraction, NOT a real duplicate import. A
 * user who re-uploads the same file after a transient agent failure
 * should NOT see "this file was already imported on …" because nothing
 * usable was actually imported. Plan §6 Group D follow-up.
 *
 * @return ?array{document_id: int, name: string, date: string}
 */
function w2_dup_check_file(int $patientId, int $currentDocId, string $hash): ?array
{
    if ($patientId <= 0 || $currentDocId <= 0 || $hash === '') {
        return null;
    }
    $row = sqlQuery(
        'SELECT d.id, d.name, d.`date` FROM documents d '
        . 'INNER JOIN pending_extraction pe '
        . '    ON CAST(pe.document_id AS UNSIGNED) = d.id '
        . 'WHERE d.hash = ? AND d.foreign_id = ? AND d.id != ? '
        . '  AND pe.extraction_json IS NOT NULL '
        . 'ORDER BY d.id DESC LIMIT 1',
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

/**
 * Normalize a string for fuzzy title comparison: lowercase, strip
 * whitespace + ASCII punctuation. Used for medication and allergy
 * matching. Plan §3.
 */
function w2_dup_normalize_title(string $s): string
{
    $s = strtolower(trim($s));
    // Drop whitespace and the punctuation set that commonly varies in
    // medication / allergy names (period, comma, apostrophe, parens,
    // hyphens, slashes).
    return preg_replace('/[\s\.,\(\)\[\]\'\/\\\\\-]+/u', '', $s) ?? $s;
}

/**
 * Per-extraction content-level dup check. Returns a structured map
 * keyed by extraction-array index. The shape varies by doc_type:
 *
 *   lab_pdf:
 *     ['fields' => [ '0' => {existing_id, existing_value, existing_date,
 *                            existing_units, match_kind}, ... ] ]
 *
 *   intake_form:
 *     ['medications' => [ '0' => {existing_id, existing_title, match_kind}, ... ],
 *      'allergies'   => [ '0' => {existing_id, existing_title, match_kind}, ... ]]
 *
 * Demographics are NEVER flagged (upsert semantics — Plan §3).
 *
 * @param array<string, mixed> $extraction
 * @return array<string, array<string, array<string, mixed>>>
 */
function w2_dup_check_extraction(int $patientId, string $docType, array $extraction): array
{
    if ($patientId <= 0) {
        return [];
    }
    if ($docType === 'lab_pdf') {
        return ['fields' => w2_dup_check_lab_fields($patientId, $extraction)];
    }
    if ($docType === 'intake_form') {
        return [
            'medications' => w2_dup_check_intake_medications($patientId, $extraction),
            'allergies'   => w2_dup_check_intake_allergies($patientId, $extraction),
        ];
    }
    return [];
}

/**
 * Per-field lab dup check. For each field:
 *   - Same LOINC (case-insensitive)
 *   - Collection date within ±1 calendar day
 *   - Numeric value within ±5%; non-numeric falls back to exact
 *     case-insensitive string match (whitespace-collapsed)
 *
 * Returns a map keyed by string field-index → match descriptor, or an
 * empty array when no overlap.
 *
 * @return array<string, array{existing_id: int, existing_value: string,
 *     existing_date: string, existing_units: string, match_kind: string}>
 */
function w2_dup_check_lab_fields(int $patientId, array $extraction): array
{
    $fields = is_array($extraction['fields'] ?? null) ? $extraction['fields'] : [];
    $out = [];
    foreach ($fields as $i => $field) {
        if (!is_array($field)) continue;
        $loinc = trim((string) ($field['loinc'] ?? ''));
        $date  = trim((string) ($field['collection_date'] ?? ''));
        if ($loinc === '' || $date === '') continue;
        $rows = sqlStatement(
            'SELECT pr.procedure_result_id AS id, pr.result, pr.`date`, pr.units '
            . 'FROM `procedure_result` pr '
            . 'JOIN `procedure_report` rpt ON rpt.procedure_report_id = pr.procedure_report_id '
            . 'JOIN `procedure_order` po ON po.procedure_order_id = rpt.procedure_order_id '
            . 'WHERE po.patient_id = ? '
            . '  AND LOWER(pr.result_code) = LOWER(?) '
            . '  AND ABS(DATEDIFF(pr.`date`, ?)) <= 1',
            [$patientId, $loinc, $date],
        );
        $candidates = [];
        while ($r = sqlFetchArray($rows)) {
            $candidates[] = [
                'id'     => (int) $r['id'],
                'result' => (string) ($r['result'] ?? ''),
                'date'   => (string) ($r['date'] ?? ''),
                'units'  => (string) ($r['units'] ?? ''),
            ];
        }
        if ($candidates === []) continue;

        // Now classify match_kind. Try exact first, then fuzzy for
        // numeric values within ±5%, else fall through.
        $newValRaw = (string) ($field['value'] ?? '');
        $newValTrim = trim($newValRaw);
        $newNumeric = is_numeric($newValTrim) ? (float) $newValTrim : null;
        $matched = null;
        foreach ($candidates as $cand) {
            $candValTrim = trim($cand['result']);
            $candNumeric = is_numeric($candValTrim) ? (float) $candValTrim : null;
            if ($newNumeric !== null && $candNumeric !== null) {
                if ($candNumeric === 0.0) {
                    if ($newNumeric === 0.0) {
                        $matched = $cand;
                        $matched['match_kind'] = 'exact';
                        break;
                    }
                } else {
                    $delta = abs($newNumeric - $candNumeric) / abs($candNumeric);
                    if ($delta < 1e-9) {
                        $matched = $cand;
                        $matched['match_kind'] = 'exact';
                        break;
                    }
                    if ($delta <= 0.05) {
                        // Keep looking for an exact match before settling
                        // for fuzzy — but record the fuzzy candidate.
                        if ($matched === null) {
                            $matched = $cand;
                            $matched['match_kind'] = 'fuzzy';
                        }
                    }
                }
                continue;
            }
            // Non-numeric fallback: case-insensitive equality on
            // whitespace-collapsed value.
            $newCollapsed  = strtolower(preg_replace('/\s+/', ' ', $newValTrim) ?? $newValTrim);
            $candCollapsed = strtolower(preg_replace('/\s+/', ' ', $candValTrim) ?? $candValTrim);
            if ($newCollapsed !== '' && $newCollapsed === $candCollapsed) {
                $matched = $cand;
                $matched['match_kind'] = 'exact';
                break;
            }
        }
        if ($matched === null) continue;
        $out[(string) $i] = [
            'existing_id'    => (int) $matched['id'],
            'existing_value' => (string) $matched['result'],
            'existing_date'  => (string) $matched['date'],
            'existing_units' => (string) $matched['units'],
            'match_kind'     => (string) $matched['match_kind'],
        ];
    }
    return $out;
}

/**
 * Per-medication intake dup check. Matches on normalized title against
 * `lists` rows of type='medication' for the patient.
 *
 * @return array<string, array{existing_id: int, existing_title: string, match_kind: string}>
 */
function w2_dup_check_intake_medications(int $patientId, array $extraction): array
{
    return w2_dup_check_intake_list($patientId, $extraction, 'current_medications', 'name', 'medication');
}

/**
 * Per-allergy intake dup check. Matches on normalized title (substance)
 * against `lists` rows of type='allergy' for the patient.
 *
 * @return array<string, array{existing_id: int, existing_title: string, match_kind: string}>
 */
function w2_dup_check_intake_allergies(int $patientId, array $extraction): array
{
    return w2_dup_check_intake_list($patientId, $extraction, 'allergies', 'substance', 'allergy');
}

/**
 * Shared backend for medication / allergy dup checks. Pulls the list
 * once per call and matches via in-PHP normalize so name variations like
 * "Pen.icillin" / "penicillin" / "Pen Icillin" all collide.
 *
 * @return array<string, array{existing_id: int, existing_title: string, match_kind: string}>
 */
function w2_dup_check_intake_list(int $patientId, array $extraction, string $arrayKey, string $titleKey, string $listType): array
{
    $rows = is_array($extraction[$arrayKey] ?? null) ? $extraction[$arrayKey] : [];
    if ($rows === []) return [];

    // Pull all of this patient's existing rows of the given list type
    // once. Indexed by normalized title for O(1) lookups across N
    // extracted entries.
    $existing = sqlStatement(
        'SELECT id, title FROM `lists` WHERE pid = ? AND type = ?',
        [$patientId, $listType],
    );
    $byNormTitle = [];
    while ($e = sqlFetchArray($existing)) {
        $norm = w2_dup_normalize_title((string) ($e['title'] ?? ''));
        if ($norm === '') continue;
        if (!isset($byNormTitle[$norm])) {
            $byNormTitle[$norm] = ['id' => (int) $e['id'], 'title' => (string) ($e['title'] ?? '')];
        }
    }
    if ($byNormTitle === []) return [];

    $out = [];
    foreach ($rows as $i => $row) {
        if (!is_array($row)) continue;
        $titleRaw = (string) ($row[$titleKey] ?? '');
        $norm = w2_dup_normalize_title($titleRaw);
        if ($norm === '') continue;
        $hit = $byNormTitle[$norm] ?? null;
        if ($hit === null) continue;
        $out[(string) $i] = [
            'existing_id'    => (int) $hit['id'],
            'existing_title' => (string) $hit['title'],
            // Always 'fuzzy' for medication/allergy — the normalize step
            // is itself a fuzzy match. Even an exact-character match
            // collapses through w2_dup_normalize_title.
            'match_kind'     => 'fuzzy',
        ];
    }
    return $out;
}
