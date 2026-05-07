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
 * Returns true when an extraction_json blob contains no clinically
 * useful data — empty `fields[]` for lab_pdf, no demographics + no
 * medications + no allergies for intake_form, empty `medications[]`
 * for medication_list. The schema validator accepts these as valid
 * (empty arrays pass) so they show up as "successful extractions"
 * but the user sees blank review forms. Treating them as failed
 * extractions surfaces a warning toast AND keeps them from tripping
 * the file-level dup check on retry. Plan §6 Group D follow-up.
 */
function w2_extraction_is_empty(?string $jsonStr): bool
{
    if ($jsonStr === null || $jsonStr === '') return true;
    $data = json_decode($jsonStr, true);
    if (!is_array($data)) return true;
    $version = (string) ($data['schema_version'] ?? '');
    if ($version === 'lab_pdf.v1') {
        $fields = $data['fields'] ?? null;
        return !is_array($fields) || count($fields) === 0;
    }
    if ($version === 'intake_form.v1') {
        $demo = $data['demographics'] ?? [];
        $hasDemo = is_array($demo) && (
            trim((string) ($demo['name'] ?? '')) !== ''
            || ((string) ($demo['dob'] ?? '') !== '' && (string) ($demo['dob'] ?? '') !== '1900-01-01')
        );
        $meds = $data['current_medications'] ?? null;
        $allergies = $data['allergies'] ?? null;
        $hasMeds = is_array($meds) && count($meds) > 0;
        $hasAllergies = is_array($allergies) && count($allergies) > 0;
        return !$hasDemo && !$hasMeds && !$hasAllergies;
    }
    if ($version === 'medication_list.v1') {
        $meds = $data['medications'] ?? null;
        return !is_array($meds) || count($meds) === 0;
    }
    return false; // Unknown schema — be conservative; treat as non-empty.
}

/**
 * Return a previous import of the same file bytes for the same patient,
 * or null. Matches on `documents.hash` (sha3-512) which OpenEMR's
 * `Document::createDocument` populates on every upload — see
 * library/classes/Document.class.php:1121.
 *
 * The current upload's row is excluded by id so the user doesn't see
 * "this file is a duplicate of itself."
 *
 * Excludes prior uploads whose extraction was never persisted (NULL
 * extraction_json) AND prior uploads whose extraction was empty/skeletal
 * — both are functionally "failed extraction" leftovers and should not
 * trip the dup-check on retry. A user who re-uploads the same file
 * after a transient agent failure (HTTP 502 OR HTTP 200 with empty
 * data) should NOT see "this file was already imported on …" — nothing
 * usable was actually imported. Plan §6 Group D follow-up.
 *
 * @return ?array{document_id: int, name: string, date: string}
 */
function w2_dup_check_file(int $patientId, int $currentDocId, string $hash): ?array
{
    if ($patientId <= 0 || $currentDocId <= 0 || $hash === '') {
        return null;
    }
    // Pull all candidate prior rows (ordered newest first) and filter
    // empty-extraction rows in PHP. Doing the empty-check in SQL would
    // mean parsing JSON in MariaDB which isn't portable across the
    // versions we target. The candidate set is tiny (one patient's
    // hash collisions; typically 0-1 rows) so the in-PHP filter is
    // cheap.
    $rs = sqlStatement(
        'SELECT d.id, d.name, d.`date`, pe.extraction_json '
        . 'FROM documents d '
        . 'INNER JOIN pending_extraction pe '
        . '    ON CAST(pe.document_id AS UNSIGNED) = d.id '
        . 'WHERE d.hash = ? AND d.foreign_id = ? AND d.id != ? '
        . 'ORDER BY d.id DESC',
        [$hash, $patientId, $currentDocId],
    );
    while ($row = sqlFetchArray($rs)) {
        if (w2_extraction_is_empty($row['extraction_json'] ?? null)) continue;
        return [
            'document_id' => (int) $row['id'],
            'name'        => (string) ($row['name'] ?? ''),
            'date'        => (string) ($row['date'] ?? ''),
        ];
    }
    return null;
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
