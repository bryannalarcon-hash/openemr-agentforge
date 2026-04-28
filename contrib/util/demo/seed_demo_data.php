<?php

/**
 * Demo data seeder for AgentForge / Clinical Co-Pilot work.
 *
 * Adds: ~10 staff users (with ACL + facility), ~200 appointments distributed
 * across the past 60 and next 14 days, ~100 internal messages.
 *
 * Patient data is assumed to already exist (loaded via Synthea CCDA import).
 *
 * Run inside the openemr container from the webroot:
 *   php contrib/util/demo/seed_demo_data.php
 *
 * Idempotent on re-run for users (skips by username), appointments and
 * messages append fresh batches.
 */

declare(strict_types=1);

$_GET['site'] = 'default';
$ignoreAuth = true;
$sessionAllowWrite = true;

require_once '/var/www/localhost/htdocs/openemr/interface/globals.php';
require_once '/var/www/localhost/htdocs/openemr/library/sql.inc.php';

use OpenEMR\Common\Auth\AuthHash;
use OpenEMR\Common\Acl\AclExtended;
use OpenEMR\Services\AppointmentService;
use OpenEMR\Services\MessageService;

const FACILITY_ID = 3;
const DEMO_PASSWORD = 'demo1234';

mt_srand(20260427);

function out(string $msg): void
{
    fwrite(STDOUT, $msg . "\n");
}

function pickOne(array $arr)
{
    return $arr[array_rand($arr)];
}

function ensureUser(array $u): int
{
    $existing = sqlQuery("SELECT id FROM users WHERE username = ?", [$u['username']]);
    if (!empty($existing['id'])) {
        return (int)$existing['id'];
    }

    $authHash = new AuthHash();
    $plainPwd = DEMO_PASSWORD;
    $hashed = $authHash->passwordHash($plainPwd);

    sqlStatement(
        "INSERT INTO users
            (username, password, fname, lname, mname, federaltaxid, federaldrugid,
             upin, facility, facility_id, see_auth, active, npi, title, specialty,
             billname, email, url, assistant, organization, valedictory, street,
             streetb, city, state, zip, phone, fax, phonew1, phonecell, notes,
             cal_ui, taxonomy, calendar, abook_type, default_warehouse, irnpool,
             physician_type, main_menu_role, patient_menu_role, portal_user,
             supervisor_id, billing_facility_id, authorized, info)
         VALUES
            (?, '', ?, ?, '', '', '', '', ?, ?, 3, 1, ?, ?, ?,
             ?, ?, '', '', '', '', '', '', '', '', '', '', '', '', '', '',
             1, ?, ?, ?, '', '', ?, 'standard', 'standard', 0, 0, 0, ?, ?)",
            [
                $u['username'],
                $u['fname'],
                $u['lname'],
                'Demo Clinic',
                FACILITY_ID,
                $u['npi'] ?? '',
                $u['title'] ?? '',
                $u['specialty'] ?? '',
                $u['fname'] . ' ' . $u['lname'],
                $u['email'] ?? '',
                $u['taxonomy'] ?? '207Q00000X',
                $u['calendar'] ?? 0,
                $u['abook_type'] ?? '',
                $u['physician_type'] ?? '',
                $u['authorized'] ?? 0,
                $u['info'] ?? '',
            ]
    );

    $row = sqlQuery("SELECT id FROM users WHERE username = ?", [$u['username']]);
    $userId = (int) $row['id'];

    sqlStatement(
        "INSERT INTO users_secure (id, username, password, last_update_password)
         VALUES (?, ?, ?, NOW())",
        [$userId, $u['username'], $hashed]
    );

    sqlStatement(
        "INSERT INTO users_facility (tablename, table_id, facility_id, warehouse_id)
         VALUES ('users', ?, ?, '')",
        [$userId, FACILITY_ID]
    );

    AclExtended::addUserAros($u['username'], [$u['acl_group']]);

    out(sprintf('  + user %-22s  acl=%-15s  authorized=%d', $u['username'], $u['acl_group'], (int)($u['authorized'] ?? 0)));
    return $userId;
}

// ----------------------------------------------------------------------
// PHASE 1: STAFF
// ----------------------------------------------------------------------
out('Phase 1: Staff users');

$staff = [
    // Physicians (authorized + calendar)
    ['username' => 'dr_chen',     'fname' => 'Wei',      'lname' => 'Chen',      'title' => 'MD', 'specialty' => 'Internal Medicine',  'npi' => '1003456701', 'email' => 'wchen@demo.local',     'acl_group' => 'Physicians', 'authorized' => 1, 'calendar' => 1, 'physician_type' => 'doctor'],
    ['username' => 'dr_patel',    'fname' => 'Anita',    'lname' => 'Patel',     'title' => 'MD', 'specialty' => 'Family Medicine',    'npi' => '1003456702', 'email' => 'apatel@demo.local',    'acl_group' => 'Physicians', 'authorized' => 1, 'calendar' => 1, 'physician_type' => 'doctor'],
    ['username' => 'dr_okonkwo',  'fname' => 'Jonas',    'lname' => 'Okonkwo',   'title' => 'MD', 'specialty' => 'Cardiology',         'npi' => '1003456703', 'email' => 'jokonkwo@demo.local',  'acl_group' => 'Physicians', 'authorized' => 1, 'calendar' => 1, 'physician_type' => 'doctor'],
    // Nurse Practitioners
    ['username' => 'np_garcia',   'fname' => 'Maria',    'lname' => 'Garcia',    'title' => 'NP', 'specialty' => 'Primary Care',       'npi' => '1003456704', 'email' => 'mgarcia@demo.local',   'acl_group' => 'Physicians', 'authorized' => 1, 'calendar' => 1, 'physician_type' => 'other'],
    ['username' => 'np_thompson', 'fname' => 'Sarah',    'lname' => 'Thompson',  'title' => 'NP', 'specialty' => 'Geriatrics',         'npi' => '1003456705', 'email' => 'sthompson@demo.local', 'acl_group' => 'Physicians', 'authorized' => 1, 'calendar' => 1, 'physician_type' => 'other'],
    // Nurses (Clinicians)
    ['username' => 'rn_alvarez',  'fname' => 'Diana',    'lname' => 'Alvarez',   'title' => 'RN', 'specialty' => 'Triage Nurse',       'acl_group' => 'Clinicians',     'authorized' => 0, 'calendar' => 0],
    ['username' => 'rn_walker',   'fname' => 'Tyrone',   'lname' => 'Walker',    'title' => 'RN', 'specialty' => 'Floor Nurse',        'acl_group' => 'Clinicians',     'authorized' => 0, 'calendar' => 0],
    ['username' => 'lpn_nguyen',  'fname' => 'Linh',     'lname' => 'Nguyen',    'title' => 'LPN','specialty' => 'Clinic Nurse',       'acl_group' => 'Clinicians',     'authorized' => 0, 'calendar' => 0],
    // Front Desk
    ['username' => 'fd_johnson',  'fname' => 'Brittany', 'lname' => 'Johnson',   'title' => '',   'specialty' => 'Front Desk',         'acl_group' => 'Front Office',   'authorized' => 0, 'calendar' => 0],
    ['username' => 'fd_kim',      'fname' => 'Daniel',   'lname' => 'Kim',       'title' => '',   'specialty' => 'Front Desk Lead',    'acl_group' => 'Front Office',   'authorized' => 0, 'calendar' => 0],
    // Billing
    ['username' => 'billing_ross','fname' => 'Karen',    'lname' => 'Ross',      'title' => '',   'specialty' => 'Billing Specialist', 'acl_group' => 'Accounting',     'authorized' => 0, 'calendar' => 0],
];

$staffIds = [];
foreach ($staff as $u) {
    $staffIds[$u['username']] = ensureUser($u);
}

// ----------------------------------------------------------------------
// PHASE 2: APPOINTMENTS
// ----------------------------------------------------------------------
out("\nPhase 2: Appointments");

$apptSvc = new AppointmentService();

// Pick the calendar-enabled providers
$providerUsernames = ['dr_chen', 'dr_patel', 'dr_okonkwo', 'np_garcia', 'np_thompson'];
$providerIds = array_map(fn($u) => $staffIds[$u], $providerUsernames);

$catRows = sqlStatement("SELECT pc_catid, pc_catname FROM openemr_postcalendar_categories WHERE pc_active = 1 AND pc_catid IN (5, 9, 10, 13, 14)");
$categories = [];
while ($r = sqlFetchArray($catRows)) {
    $categories[(int)$r['pc_catid']] = $r['pc_catname'];
}
if (empty($categories)) {
    $catRows = sqlStatement("SELECT pc_catid, pc_catname FROM openemr_postcalendar_categories WHERE pc_active = 1");
    while ($r = sqlFetchArray($catRows)) {
        $categories[(int)$r['pc_catid']] = $r['pc_catname'];
    }
}
$categoryIds = array_keys($categories);

$patients = [];
$patientRows = sqlStatement("SELECT pid, fname, lname FROM patient_data ORDER BY pid");
while ($r = sqlFetchArray($patientRows)) {
    $patients[] = $r;
}
out(sprintf('  patients=%d  providers=%d  categories=%d', count($patients), count($providerIds), count($categoryIds)));

if (count($patients) < 1 || empty($providerIds) || empty($categoryIds)) {
    out('  ! cannot create appointments — missing patients/providers/categories');
} else {
    $apptStatuses = [
        'past'   => ['>', '>', '>', '>', '?', 'x'], // mostly checked-out, some no-show/cancel
        'today'  => ['@', '@', '~', '-'],
        'future' => ['-', '-', '-', '-', '^'],
    ];

    $created = 0;
    $startSlots = ['08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30',
                   '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30'];

    // For each patient, generate 3-8 appointments
    foreach ($patients as $patient) {
        $count = mt_rand(3, 8);
        for ($i = 0; $i < $count; $i++) {
            $offsetDays = mt_rand(-60, 14);
            $bucket = $offsetDays < 0 ? 'past' : ($offsetDays === 0 ? 'today' : 'future');
            $date = (new DateTimeImmutable("$offsetDays days"))->format('Y-m-d');

            // Skip weekends
            if (in_array((int)(new DateTimeImmutable($date))->format('N'), [6, 7], true)) {
                $i--;
                continue;
            }

            $catId = pickOne($categoryIds);
            $providerId = pickOne($providerIds);
            $startTime = pickOne($startSlots);
            $duration = pickOne([900, 1800, 1800, 1800, 2700, 3600]); // seconds
            $status = pickOne($apptStatuses[$bucket]);
            $catName = $categories[$catId];

            $title = $catName . ' - ' . $patient['fname'] . ' ' . $patient['lname'];
            $hometext = pickOne([
                'Routine follow-up',
                'Medication review',
                'Lab results discussion',
                'New patient intake',
                'Annual physical',
                'Blood pressure check',
                'Diabetes management',
                'Telehealth follow-up',
                'Post-discharge visit',
                'Wellness visit',
            ]);

            $data = [
                'pc_catid'             => $catId,
                'pc_title'             => substr($title, 0, 150),
                'pc_duration'          => $duration,
                'pc_hometext'          => $hometext,
                'pc_apptstatus'        => $status,
                'pc_eventDate'         => $date,
                'pc_startTime'         => $startTime,
                'pc_facility'          => FACILITY_ID,
                'pc_billing_location'  => FACILITY_ID,
                'pc_aid'               => $providerId,
            ];

            try {
                $result = $apptSvc->insert((int)$patient['pid'], $data);
                if ($result) {
                    $created++;
                }
            } catch (\Throwable $e) {
                // First failure: print the reason so we can debug; then keep going quietly
                if ($created === 0) {
                    out('  ! first insert failed: ' . $e->getMessage());
                    out('  ! data=' . json_encode($data));
                }
            }
        }
    }
    out("  + appointments created: $created");
}

// ----------------------------------------------------------------------
// PHASE 3: MESSAGES
// ----------------------------------------------------------------------
out("\nPhase 3: Internal messages");

$msgSvc = new MessageService();

$messageTemplates = [
    ['title' => 'Lab results back',           'body' => 'Lipid panel back for {patient}. LDL elevated at 168. Suggest discussing statin therapy at next visit.'],
    ['title' => 'Refill request',             'body' => 'Patient {patient} called requesting refill on metformin 500mg. Last fill was 90 days ago, due for follow-up.'],
    ['title' => 'New referral',               'body' => '{patient} referred to cardiology for evaluation of new-onset atrial fibrillation noted on EKG today.'],
    ['title' => 'Imaging report received',    'body' => 'Chest X-ray for {patient} read as no acute findings. Mild cardiomegaly noted, recommend echo for follow-up.'],
    ['title' => 'Patient called',             'body' => '{patient} called regarding ongoing back pain despite NSAIDs. Asking about PT referral. Please advise.'],
    ['title' => 'Insurance preauth needed',   'body' => 'Preauth required for MRI lumbar spine on {patient}. Submitted to insurance, awaiting response.'],
    ['title' => 'Coverage verification',      'body' => '{patient}\'s insurance was verified. Active coverage, $40 specialist copay confirmed for visit on {date}.'],
    ['title' => 'Vitals concerning',          'body' => 'BP for {patient} today was 168/102 in clinic. Patient asymptomatic. Please advise re: medication adjustment.'],
    ['title' => 'No-show follow-up',          'body' => '{patient} no-show for appointment on {date}. Front desk attempted reschedule, left voicemail.'],
    ['title' => 'Discharge summary',          'body' => 'Discharge summary from St. Mary\'s for {patient} (admitted for COPD exacerbation) has been uploaded to chart.'],
    ['title' => 'Allergy update',             'body' => '{patient} reported new sulfa allergy (rash) — added to chart. Please review prior prescriptions.'],
    ['title' => 'Care plan reminder',         'body' => 'Reminder: {patient} due for diabetic foot exam and HbA1c. Last A1c was 9.2% three months ago.'],
    ['title' => 'Schedule change',            'body' => 'Heads up — clinic will close early Friday for staff training. Please reschedule afternoon patients.'],
    ['title' => 'New protocol',               'body' => 'Updated COVID screening protocol effective Monday. See attached email for details.'],
    ['title' => 'Patient portal question',    'body' => '{patient} sent portal message asking about CT scan results. Please respond when available.'],
];

$senders = ['rn_alvarez', 'rn_walker', 'lpn_nguyen', 'fd_johnson', 'fd_kim', 'np_garcia', 'np_thompson', 'billing_ross'];
$recipients = ['dr_chen', 'dr_patel', 'dr_okonkwo', 'np_garcia', 'np_thompson', 'rn_alvarez', 'rn_walker'];

$messagesCreated = 0;
$targetMessages = 100;

for ($i = 0; $i < $targetMessages; $i++) {
    $patient = pickOne($patients);
    $template = pickOne($messageTemplates);
    $sender = pickOne($senders);
    $recipient = pickOne($recipients);
    if ($sender === $recipient) {
        continue;
    }

    $body = strtr($template['body'], [
        '{patient}' => $patient['fname'] . ' ' . $patient['lname'],
        '{date}'    => (new DateTimeImmutable(mt_rand(-30, 0) . ' days'))->format('Y-m-d'),
    ]);

    // Distribution: 60% New, 30% Read, 10% Done
    $r = mt_rand(1, 100);
    $status = $r <= 60 ? 'New' : ($r <= 90 ? 'Read' : 'Done');

    $data = [
        'body'           => $body,
        'to'             => $recipient,
        'from'           => $sender,
        'groupname'      => 'Default',
        'title'          => $template['title'],
        'message_status' => $status,
    ];

    try {
        $result = $msgSvc->insert((int)$patient['pid'], $data);
        if ($result) {
            $messagesCreated++;
        } else {
            if ($messagesCreated === 0) {
                out('  ! first message insert returned false; data=' . json_encode($data));
            }
        }
    } catch (\Throwable $e) {
        if ($messagesCreated === 0) {
            out('  ! first message insert threw: ' . $e->getMessage());
        }
    }
}
out("  + messages created: $messagesCreated");

// ----------------------------------------------------------------------
// SUMMARY
// ----------------------------------------------------------------------
out("\nFinal counts:");
$rows = sqlStatement("
    SELECT
      (SELECT COUNT(*) FROM users WHERE username NOT IN ('admin','phimail-service','portal-user','oe-system','ExternalProvider') AND username IS NOT NULL AND username != '') AS demo_users,
      (SELECT COUNT(*) FROM patient_data) AS patients,
      (SELECT COUNT(*) FROM openemr_postcalendar_events) AS appointments,
      (SELECT COUNT(*) FROM pnotes WHERE deleted=0) AS messages,
      (SELECT COUNT(*) FROM form_encounter) AS encounters,
      (SELECT COUNT(*) FROM lists WHERE type='medical_problem') AS problems,
      (SELECT COUNT(*) FROM lists WHERE type='medication') AS meds
");
$r = sqlFetchArray($rows);
foreach ($r as $k => $v) {
    out(sprintf('  %-15s %s', $k, $v));
}
