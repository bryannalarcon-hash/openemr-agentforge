<?php

/**
 * Clinical Co-Pilot Module Bootstrap class.
 *
 * Registers a listener on MenuEvent::MENU_UPDATE to inject a "Clinical Co-Pilot"
 * entry under the Miscellaneous top-level menu item.  When clicked, the menu
 * item triggers OpenEMR's navigateTab() JS API to open the chat UI as a named
 * bottom tab ("ccp") — the same mechanism Calendar and Messages use.
 *
 * The old right-rail SectionEvent listener has been removed.  The chat UI now
 * lives exclusively as a standalone tab page at
 * public/tab.php (served over the module's public/ web path).
 *
 * Pattern mirrors how other modules hook into the menu:
 *   src/Menu/MenuEvent.php  MENU_UPDATE event
 *   src/Menu/MainMenuRole.php  getMenu() dispatch
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

namespace OpenEMR\Modules\ClinicalCopilot;

use OpenEMR\Core\OEGlobalsBag;
use OpenEMR\Menu\MenuEvent;
use Symfony\Component\EventDispatcher\EventDispatcherInterface;

class Bootstrap
{
    public const MODULE_INSTALLATION_PATH = '/interface/modules/custom_modules/oe-module-clinical-copilot';
    public const MODULE_NAME = 'oe-module-clinical-copilot';

    /**
     * Tab name (target frame name) used by navigateTab().
     * Must be unique across all tabs; short alphanumeric string.
     */
    public const TAB_NAME = 'ccp';

    /**
     * Sequential number used for the seq field when inserting a default_open_tabs
     * row.  Pick a high number so the Co-Pilot tab sorts last among defaults.
     */
    public const DEFAULT_TAB_SEQ = 90;

    private readonly string $moduleWebPath;

    public function __construct(
        private readonly EventDispatcherInterface $eventDispatcher
    ) {
        $this->moduleWebPath = OEGlobalsBag::getInstance()->getWebRoot()
            . self::MODULE_INSTALLATION_PATH;
    }

    /**
     * Wire all event listeners.
     */
    public function subscribeToEvents(): void
    {
        $this->registerMenuEntry();
    }

    /**
     * Listen on MenuEvent::MENU_UPDATE and inject a "Clinical Co-Pilot" item
     * into the "Miscellaneous" top-level group.
     *
     * The item's url field is a javascript: pseudo-URL that calls the global
     * navigateTab() function (defined in tabs_view_model.js) to open or
     * focus the chat tab without a page reload.
     */
    public function registerMenuEntry(): void
    {
        $this->eventDispatcher->addListener(
            MenuEvent::MENU_UPDATE,
            $this->addCopilotMenuItem(...)
        );
    }

    /**
     * Listener: inject the Co-Pilot menu entry.
     *
     * @param MenuEvent $event
     * @return MenuEvent
     */
    public function addCopilotMenuItem(MenuEvent $event): MenuEvent
    {
        $menu = $event->getMenu();

        // Build the tab URL — resolves to the module's public/tab.php page
        // which is a self-contained full-frame version of the chat UI.
        // Always carries ?site=default so OpenEMR's globals.php can fall
        // back to it when the session's site_id has been rotated/cleared
        // (otherwise the iframe 400s with "Site ID is missing from
        // session data!" and the Co-Pilot tab vanishes).
        $tabUrl = $this->moduleWebPath . '/public/tab.php?site=default';

        // The menu item uses navigateTab() which is defined in tabs_view_model.js
        // and is available on the top frame.  The target name "ccp" uniquely
        // identifies this tab; navigateTab() will reuse it if already open.
        $copilotItem = (object) [
            'label'       => xl('Clinical Co-Pilot'),
            'menu_id'     => 'ccp0',
            'target'      => self::TAB_NAME,
            'url'         => $tabUrl,
            'children'    => [],
            'requirement' => 0,
            'acl_req'     => ['patients', 'demo'],
        ];

        // Walk the top-level menu array and append to "Miscellaneous".
        foreach ($menu as $topItem) {
            if (isset($topItem->label) && $topItem->label === 'Miscellaneous') {
                $topItem->children[] = $copilotItem;
                break;
            }
        }

        $event->setMenu($menu);
        return $event;
    }
}
