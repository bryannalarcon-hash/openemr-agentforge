<?php

/**
 * Clinical Co-Pilot Module Bootstrap class.
 *
 * Registers listeners on MenuEvent::MENU_UPDATE to inject menu entries under
 * the Miscellaneous top-level menu item:
 *
 *   - "Clinical Co-Pilot": triggers OpenEMR's navigateTab() JS API to open the
 *     chat UI as a named bottom tab ("ccp") — the same mechanism Calendar and
 *     Messages use.
 *
 *   - "Langfuse Observability" (admin/super only): opens the Langfuse dashboard
 *     (read from the LANGFUSE_BASE_URL env var) in a new browser tab.  The
 *     entry is hidden when LANGFUSE_BASE_URL is unset or empty.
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

use OpenEMR\Common\Acl\AclMain;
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
        // OEGlobalsBag::getWebRoot() exists only in our fork's master OpenEMR
        // source. The deployed openemr/openemr:latest base image is older
        // and doesn't have it — fall back to $GLOBALS['webroot'] (always
        // populated by globals.php regardless of OpenEMR version).
        $bag = OEGlobalsBag::getInstance();
        $webRoot = method_exists($bag, 'getWebRoot')
            ? $bag->getWebRoot()
            : (string) ($GLOBALS['webroot'] ?? '');
        $this->moduleWebPath = $webRoot . self::MODULE_INSTALLATION_PATH;
    }

    /**
     * Wire all event listeners.
     */
    public function subscribeToEvents(): void
    {
        $this->registerMenuEntry();
        $this->registerLangfuseMenuEntry();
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
     * Listen on MenuEvent::MENU_UPDATE and inject a "Langfuse Observability"
     * item into the "Miscellaneous" top-level group.
     *
     * The item is only injected when:
     *   - LANGFUSE_BASE_URL is set and non-empty in the environment.
     *   - The currently logged-in user has the admin/super ACL.
     *
     * The link opens in a new browser tab using a javascript: pseudo-URL that
     * calls window.open() with noopener,noreferrer features.  OpenEMR's menu
     * click handler (menuActionClick in tabs_view_model.js) routes all menu
     * items through navigateTab(), which opens content inside the bottom iframe
     * tab strip — NOT in a new window — so a plain https:// URL with
     * target="_blank" would have no effect.  A javascript: URL that calls
     * window.open() directly on the top frame is the only supported mechanism
     * for externalising a menu link to a real browser tab.
     */
    public function registerLangfuseMenuEntry(): void
    {
        $this->eventDispatcher->addListener(
            MenuEvent::MENU_UPDATE,
            $this->addLangfuseMenuItem(...)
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
        // Idempotent — if a child with menu_id 'ccp0' already exists, skip.
        // (Required on Railway where init-sites.sh pre-injects the entry into
        // standard.json at boot AND this listener also fires.)
        foreach ($menu as $topItem) {
            if (isset($topItem->label) && $topItem->label === 'Miscellaneous') {
                foreach ($topItem->children ?? [] as $existing) {
                    if (isset($existing->menu_id) && $existing->menu_id === 'ccp0') {
                        $event->setMenu($menu);
                        return $event;
                    }
                }
                $topItem->children[] = $copilotItem;
                break;
            }
        }

        $event->setMenu($menu);
        return $event;
    }

    /**
     * Listener: inject the Langfuse Observability menu entry.
     *
     * Reads LANGFUSE_BASE_URL from the process environment (getenv() first,
     * then $_ENV as fallback).  If the variable is absent or empty the method
     * returns immediately so no broken link is added to the menu.
     *
     * The entry is additionally gated behind the admin/super ACL so that
     * regular clinician accounts never see it even when the env var is set.
     *
     * Because OpenEMR's menuActionClick() handler always routes menu items
     * through navigateTab() (bottom-frame tab strip), the only way to force
     * a real browser-tab open is to put the navigation logic inside a
     * javascript: pseudo-URL.  window.open() is called with the features
     * string "noopener,noreferrer", which is the programmatic equivalent of
     * <a rel="noopener noreferrer" target="_blank">.  This prevents the newly
     * opened Langfuse tab from retaining a reference to the OpenEMR window
     * object via window.opener.
     *
     * @param MenuEvent $event
     * @return MenuEvent
     */
    public function addLangfuseMenuItem(MenuEvent $event): MenuEvent
    {
        // 1. Resolve env var — getenv() covers apache/CLI; $_ENV covers
        //    php-fpm environments where putenv() was not called.
        $langfuseUrl = getenv('LANGFUSE_BASE_URL');
        if ($langfuseUrl === false || $langfuseUrl === '') {
            $langfuseUrl = $_ENV['LANGFUSE_BASE_URL'] ?? '';
        }

        // Fallback: read /etc/agentforge/copilot.env (same convention as
        // tab.php). Mounted into the container by deploy/install-local.sh.
        if ($langfuseUrl === '') {
            $envFile = '/etc/agentforge/copilot.env';
            if (is_readable($envFile)) {
                foreach (file($envFile, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
                    $line = trim($line);
                    if ($line === '' || str_starts_with($line, '#')) {
                        continue;
                    }
                    if (preg_match('/^LANGFUSE_BASE_URL=(.*)$/', $line, $m)) {
                        $langfuseUrl = trim($m[1], '"\'');
                        break;
                    }
                }
            }
        }

        if ($langfuseUrl === '') {
            return $event;
        }

        // 2. ACL gate — admin/super only.
        if (!AclMain::aclCheckCore('admin', 'super')) {
            return $event;
        }

        // 3. Build a javascript: URL that opens the Langfuse dashboard in a
        //    new browser tab with noopener,noreferrer.
        //    json_encode() is used to safely embed the URL string inside the
        //    JS expression — it handles any characters that would otherwise
        //    break the javascript: pseudo-URL.
        $jsUrl = 'javascript:window.open(' . json_encode($langfuseUrl) . ",'_blank','noopener,noreferrer');void 0;";

        $langfuseItem = (object) [
            'label'       => xl('Langfuse Observability'),
            'menu_id'     => 'langfuse0',
            'target'      => 'langfuse',
            'url'         => $jsUrl,
            'children'    => [],
            'requirement' => 0,
            'acl_req'     => ['admin', 'super'],
        ];

        $menu = $event->getMenu();

        // Idempotent — skip if a Langfuse entry (menu_id 'lf0' from
        // init-sites.sh injection OR 'langfuse0' from a prior listener
        // run) already lives under Misc.
        foreach ($menu as $topItem) {
            if (isset($topItem->label) && $topItem->label === 'Miscellaneous') {
                foreach ($topItem->children ?? [] as $existing) {
                    if (isset($existing->menu_id)
                        && in_array($existing->menu_id, ['langfuse0', 'lf0'], true)) {
                        $event->setMenu($menu);
                        return $event;
                    }
                }
                $topItem->children[] = $langfuseItem;
                break;
            }
        }

        $event->setMenu($menu);
        return $event;
    }
}
