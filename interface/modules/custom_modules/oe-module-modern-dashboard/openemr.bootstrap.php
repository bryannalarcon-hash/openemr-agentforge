<?php

/**
 * Modern Dashboard Module Bootstrap entry point.
 *
 * Loaded by OpenEMR's module system (ModulesApplication::loadCustomModule).
 * Mirrors the Co-Pilot bootstrap pattern: registers the PSR-4 namespace
 * and wires up event listeners that inject:
 *
 *   1. A "Modern Dashboard" item under the Miscellaneous top-level menu.
 *   2. An "Open in Modern Dashboard" button at the top of the patient
 *      demographics section list.
 *
 * The SPA itself is served as static files from this module's public/
 * directory by OpenEMR Apache. No PHP runtime is involved in serving
 * the dashboard — only the module bootstrap (this file + src/) ever
 * executes server-side.
 *
 * Pattern source: oe-module-clinical-copilot/openemr.bootstrap.php.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

use OpenEMR\Core\ModulesClassLoader;
use OpenEMR\Core\OEGlobalsBag;
use OpenEMR\Modules\ModernDashboard\Bootstrap;

/**
 * @global ModulesClassLoader $classLoader Injected by ModulesApplication::loadCustomModule
 */
$classLoader->registerNamespaceIfNotExists(
    'OpenEMR\\Modules\\ModernDashboard\\',
    __DIR__ . DIRECTORY_SEPARATOR . 'src'
);

// Resolve the EventDispatcher in a version-tolerant way. Same gap the
// Co-Pilot bootstrap navigates: fork-master OpenEMR exposes
// `OEGlobalsBag::getKernel()`, the deployed openemr/openemr:latest base
// image is older and uses `$GLOBALS['kernel']` directly.
$eventDispatcher = null;
$bag = OEGlobalsBag::getInstance();
if (method_exists($bag, 'getKernel')) {
    $kernel = $bag->getKernel();
    if ($kernel !== null && method_exists($kernel, 'getEventDispatcher')) {
        $eventDispatcher = $kernel->getEventDispatcher();
    }
}
if ($eventDispatcher === null && isset($GLOBALS['kernel']) && method_exists($GLOBALS['kernel'], 'getEventDispatcher')) {
    $eventDispatcher = $GLOBALS['kernel']->getEventDispatcher();
}

// Fail soft when the dispatcher is unavailable: the SPA static files
// are still served, only the menu/button injection is lost. The user
// can navigate via direct URL in that case.
if ($eventDispatcher !== null) {
    $bootstrap = new Bootstrap($eventDispatcher);
    $bootstrap->subscribeToEvents();
} else {
    error_log('[modern-dashboard] no EventDispatcher available — menu + demographics-button entries skipped (SPA still works via direct URL)');
}
