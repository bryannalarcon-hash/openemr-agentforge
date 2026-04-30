<?php

/**
 * Clinical Co-Pilot Module Bootstrap class.
 *
 * Registers a listener on SectionEvent::EVENT_HANDLE so that the Co-Pilot
 * panel card is injected into the patient-summary right rail ('secondary'
 * section) on every clinical chart open.  The panel is absent on all
 * non-clinical pages because SectionEvent is dispatched only from
 * interface/patient_file/summary/demographics.php.
 *
 * Pattern mirrors oe-module-dashboard-context/src/Bootstrap.php and the
 * PortalCard in src/Patient/Cards/PortalCard.php.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

namespace OpenEMR\Modules\ClinicalCopilot;

use OpenEMR\Common\Acl\AclMain;
use OpenEMR\Core\OEGlobalsBag;
use OpenEMR\Events\Core\TwigEnvironmentEvent;
use OpenEMR\Events\Patient\Summary\Card\CardModel;
use OpenEMR\Events\Patient\Summary\Card\SectionEvent;
use Symfony\Component\EventDispatcher\EventDispatcherInterface;
use Twig\Loader\FilesystemLoader;

class Bootstrap
{
    public const MODULE_INSTALLATION_PATH = '/interface/modules/custom_modules/oe-module-clinical-copilot';
    public const MODULE_NAME = 'oe-module-clinical-copilot';

    /**
     * ACL gate: only clinicians may view the Co-Pilot panel.
     * Portal users are excluded per ARCHITECTURE.md §4.7.1.
     */
    private const ACL_CATEGORY = 'patients';
    private const ACL_SUBCATEGORY = 'demo';

    private readonly string $moduleWebPath;
    private readonly string $moduleDiskPath;

    public function __construct(
        private readonly EventDispatcherInterface $eventDispatcher
    ) {
        $this->moduleWebPath = OEGlobalsBag::getInstance()->getWebRoot()
            . self::MODULE_INSTALLATION_PATH;
        $this->moduleDiskPath = __DIR__;
    }

    /**
     * Wire all event listeners.
     */
    public function subscribeToEvents(): void
    {
        $this->registerTwigTemplates();
        $this->registerPanelCard();
    }

    /**
     * Register the module's templates directory with the Twig loader so that
     * the template file referenced by the CardModel is resolvable.
     * Pattern mirrors oe-module-comlink-telehealth/src/Bootstrap.php.
     */
    public function registerTwigTemplates(): void
    {
        $this->eventDispatcher->addListener(
            TwigEnvironmentEvent::EVENT_CREATED,
            $this->addTemplateOverrideLoader(...)
        );
    }

    /**
     * @param TwigEnvironmentEvent $event
     */
    public function addTemplateOverrideLoader(TwigEnvironmentEvent $event): void
    {
        $twig = $event->getTwigEnvironment();
        $loader = $twig->getLoader();
        if ($loader instanceof FilesystemLoader) {
            $loader->addPath($this->moduleDiskPath . '/templates');
        }
    }

    /**
     * Register the panel card listener on the section-render event.
     * The listener adds the Co-Pilot card only when the 'secondary' section
     * (right rail) is being rendered.
     */
    public function registerPanelCard(): void
    {
        $this->eventDispatcher->addListener(
            SectionEvent::EVENT_HANDLE,
            $this->addCopilotCardToSection(...)
        );
    }

    /**
     * Listener: inject the Co-Pilot iframe card into the right-rail section.
     *
     * @param SectionEvent $event
     * @return SectionEvent
     */
    public function addCopilotCardToSection(SectionEvent $event): SectionEvent
    {
        if ($event->getSection() !== 'secondary') {
            return $event;
        }

        // Only render for users who have clinical (demo) access.
        // Portal users never reach this path, but we guard defensively.
        if (!AclMain::aclCheckCore(self::ACL_CATEGORY, self::ACL_SUBCATEGORY)) {
            return $event;
        }

        $panelCard = $this->buildPanelCard();
        $event->addCard($panelCard);

        return $event;
    }

    /**
     * Build the CardModel that wraps the Co-Pilot iframe.
     *
     * The iframe src points to public/panel.html with SMART launch params
     * embedded as query-string arguments so panel.js can initiate the
     * SMART authorization-code handshake on first load.
     */
    private function buildPanelCard(): CardModel
    {
        // Retrieve the current patient id from OpenEMR session globals.
        // $GLOBALS['pid'] is set by the demographics page before any module
        // listeners run.
        $pid = (int) ($GLOBALS['pid'] ?? 0);

        $fhirBase = OEGlobalsBag::getInstance()->getWebRoot() . '/apis/default/fhir';

        $panelUrl = $this->moduleWebPath . '/public/panel.html'
            . '?pid=' . rawurlencode((string) $pid)
            . '&iss=' . rawurlencode($fhirBase)
            . '&launch=' . rawurlencode('copilot-' . $pid);

        $opts = [
            'acl'                => [self::ACL_CATEGORY, self::ACL_SUBCATEGORY],
            'identifier'         => 'clinical_copilot',
            'title'              => xl('Clinical Co-Pilot'),
            'add'                => false,
            'edit'               => false,
            'collapse'           => true,
            'initiallyCollapsed' => false,
            'templateFile'       => 'clinical-copilot/panel-card.html.twig',
            'templateVariables'  => [
                'panelUrl' => $panelUrl,
                'pid'      => $pid,
            ],
        ];

        return new CardModel($opts);
    }
}
