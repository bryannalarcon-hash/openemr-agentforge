<?php

/**
 * Clinical Co-Pilot Module Bootstrap entry point.
 *
 * Loaded by OpenEMR's module system (ModulesApplication::loadCustomModule).
 * Registers the PSR-4 namespace for this module and wires up the Bootstrap
 * class that hooks into the patient-summary section render pipeline.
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
use OpenEMR\Modules\ClinicalCopilot\Bootstrap;

/**
 * @global ModulesClassLoader $classLoader Injected by ModulesApplication::loadCustomModule
 */
$classLoader->registerNamespaceIfNotExists(
    'OpenEMR\\Modules\\ClinicalCopilot\\',
    __DIR__ . DIRECTORY_SEPARATOR . 'src'
);

// Resolve the EventDispatcher in a version-tolerant way. Our fork's master
// OpenEMR exposes `OEGlobalsBag::getKernel()` (returns the Symfony kernel),
// but the deployed openemr/openemr:latest base image is slightly older and
// doesn't have that method — same gap as `getWebRoot()` / `getActiveSession()`.
//
// Try in order:
//   1. OEGlobalsBag::getInstance()->getKernel()->getEventDispatcher() (fork)
//   2. $GLOBALS['kernel']->getEventDispatcher()                       (older OpenEMR)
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

// If the EventDispatcher is unavailable, skip the subscriber wiring rather
// than 500'ing on globals.php load. The Co-Pilot tab.php URL still works
// (it's just a direct PHP script under interface/modules/) — only the
// auto-injected Misc menu entry is lost. Caller can still open the panel
// via direct URL or via OpenEMR's native module-launcher.
if ($eventDispatcher !== null) {
    $bootstrap = new Bootstrap($eventDispatcher);
    $bootstrap->subscribeToEvents();
} else {
    error_log('[copilot] no EventDispatcher available — menu entries skipped (panel still works via direct URL)');
}
