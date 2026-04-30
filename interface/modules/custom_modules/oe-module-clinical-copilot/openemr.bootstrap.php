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

$eventDispatcher = OEGlobalsBag::getInstance()->getKernel()->getEventDispatcher();
$bootstrap = new Bootstrap($eventDispatcher);
$bootstrap->subscribeToEvents();
