<?php

/**
 * Clinical Co-Pilot — full-frame tab page.
 *
 * This page is the URL that OpenEMR loads into the "ccp" bottom tab when the
 * "Clinical Co-Pilot" menu entry is clicked.  It is intentionally a thin PHP
 * wrapper around panel.html so that:
 *
 *  1. OpenEMR's session/CSRF machinery is available via globals.php.
 *  2. The FHIR base URL and patient context can be injected server-side.
 *  3. ACL gating happens on the server before any HTML is sent.
 *
 * The actual chat UI (HTML/CSS/JS) lives in panel.html / panel.js / panel.css
 * and is reused unchanged.  We simply redirect to panel.html with the
 * appropriate query-string parameters.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

require_once __DIR__ . '/../../../../globals.php';

use OpenEMR\Common\Acl\AclMain;
use OpenEMR\Core\OEGlobalsBag;

// ACL gate — only users with clinical (patients/demo) access may open the tab.
if (!AclMain::aclCheckCore('patients', 'demo')) {
    http_response_code(403);
    echo '<p>Access denied.</p>';
    exit;
}

$webRoot = OEGlobalsBag::getInstance()->getWebRoot();
$fhirBase = $webRoot . '/apis/default/fhir';

// Patient context is optional here: the tab may be opened without a selected
// patient (e.g. at login).  panel.js handles the zero-pid case gracefully by
// showing only the chat interface without a patient briefing.
$pid = (int) ($GLOBALS['pid'] ?? 0);

// Build the URL to the static panel.html that lives beside this file.
// Using a relative redirect keeps the URL stable regardless of the web root.
$moduleWebPath = $webRoot . '/interface/modules/custom_modules/oe-module-clinical-copilot';
$panelUrl = $moduleWebPath . '/public/panel.html'
    . '?pid=' . rawurlencode((string) $pid)
    . '&iss=' . rawurlencode($fhirBase)
    . '&launch=' . rawurlencode('copilot-' . $pid);

header('Location: ' . $panelUrl);
exit;
