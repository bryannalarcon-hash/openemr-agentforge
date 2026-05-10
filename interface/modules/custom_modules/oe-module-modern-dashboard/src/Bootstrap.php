<?php

/**
 * Modern Dashboard Module Bootstrap class.
 *
 * Subscribes two event listeners:
 *
 *   1. `MenuEvent::MENU_UPDATE` — injects "Modern Dashboard" under the
 *      Miscellaneous top-level menu. The link uses a `javascript:` URL
 *      that calls `navigateTab('modern-dashboard', <spa-url>)` so the
 *      SPA opens in OpenEMR's bottom-tab strip just like the Co-Pilot.
 *
 *   2. `RenderEvent::EVENT_SECTION_LIST_RENDER_TOP` — injects an
 *      "Open in Modern Dashboard" anchor at the top of the demographics
 *      section list. The href points at the SPA's patient route
 *      (`/patient/<fhir-uuid>`); we don't have the FHIR uuid at PHP-
 *      render time, so the link opens the SPA root with `?openemr_pid=<pid>`
 *      and the SPA resolves the FHIR id client-side via `Patient?_id=<...>`
 *      lookup once it boots.
 *
 * Pattern source: `oe-module-clinical-copilot/src/Bootstrap.php`. The
 * version-tolerant getWebRoot() handling is mirrored verbatim — same
 * compatibility window between the fork's master and the deployed
 * openemr/openemr:latest base image.
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 * @author    AgentForge Contributors
 * @copyright Copyright (c) 2026 AgentForge Contributors
 * @license   https://github.com/openemr/openemr/blob/master/LICENSE GNU General Public License 3
 */

declare(strict_types=1);

namespace OpenEMR\Modules\ModernDashboard;

use OpenEMR\Common\Uuid\UuidRegistry;
use OpenEMR\Core\OEGlobalsBag;
use OpenEMR\Events\PatientDemographics\RenderEvent;
use OpenEMR\Menu\MenuEvent;
use Symfony\Component\EventDispatcher\EventDispatcherInterface;

class Bootstrap
{
    public const MODULE_INSTALLATION_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard';
    public const MODULE_NAME = 'oe-module-modern-dashboard';

    /** Tab name (target frame name) used by navigateTab(). Unique across modules. */
    public const TAB_NAME = 'modern-dashboard';

    /** Menu id used to dedupe re-runs of MenuEvent::MENU_UPDATE. */
    public const MENU_ID = 'mdash0';

    private readonly string $moduleWebPath;

    public function __construct(
        private readonly EventDispatcherInterface $eventDispatcher,
    ) {
        // Same getWebRoot() compatibility shim as the Co-Pilot bootstrap.
        $bag = OEGlobalsBag::getInstance();
        $webRoot = method_exists($bag, 'getWebRoot')
            ? $bag->getWebRoot()
            : (string) ($GLOBALS['webroot'] ?? '');
        $this->moduleWebPath = $webRoot . self::MODULE_INSTALLATION_PATH;
    }

    /** Wire all event listeners. Idempotent. */
    public function subscribeToEvents(): void
    {
        $this->eventDispatcher->addListener(
            MenuEvent::MENU_UPDATE,
            $this->addModernDashboardMenuItem(...),
        );
        $this->eventDispatcher->addListener(
            RenderEvent::EVENT_SECTION_LIST_RENDER_TOP,
            $this->renderDemographicsButton(...),
        );
    }

    /**
     * Listener: inject "Modern Dashboard" under Miscellaneous.
     */
    public function addModernDashboardMenuItem(MenuEvent $event): MenuEvent
    {
        $menu = $event->getMenu();

        // SPA root URL. The trailing slash matters — Next.js export with
        // trailingSlash:true serves index.html only at the slashed path.
        $spaUrl = $this->moduleWebPath . '/public/';

        $item = (object) [
            'label'       => xl('Modern Dashboard'),
            'menu_id'     => self::MENU_ID,
            'target'      => self::TAB_NAME,
            'url'         => $spaUrl,
            'children'    => [],
            'requirement' => 0,
            'acl_req'     => ['patients', 'demo'],
        ];

        // Walk top-level menu to find Miscellaneous; idempotent if our
        // menu_id is already there (defensive against double registration
        // on fork-master where the kernel may dispatch MenuEvent twice).
        foreach ($menu as $topItem) {
            if (isset($topItem->label) && $topItem->label === 'Miscellaneous') {
                foreach ($topItem->children ?? [] as $existing) {
                    if (isset($existing->menu_id) && $existing->menu_id === self::MENU_ID) {
                        $event->setMenu($menu);
                        return $event;
                    }
                }
                $topItem->children[] = $item;
                break;
            }
        }

        $event->setMenu($menu);
        return $event;
    }

    /**
     * Listener: inject the "Open in Modern Dashboard" button at the top
     * of the patient demographics section list. Renders straight to
     * stdout — this is the contract the EVENT_SECTION_LIST_RENDER_TOP
     * dispatch site expects (echo HTML inline at the dispatch point).
     *
     * Click behavior: invoke OpenEMR's `top.navigateTab(href, tabName)`
     * via inline `onclick` so the SPA opens in the existing tab strip,
     * not a new browser window. The plain `<a target="...">` fallback
     * stays so the link is still meaningful when the JS API is missing
     * (standalone page render, RSS scraper, etc.).
     */
    public function renderDemographicsButton(RenderEvent $event): RenderEvent
    {
        $pid = (int) $event->getPid();
        if ($pid <= 0) {
            return $event;
        }
        // Resolve pid → FHIR Patient.id (UUID string) right here so the
        // demographics button can deep-link straight to the SPA's
        // patient page, bypassing the picker. patient_data.uuid is
        // binary(16); UuidRegistry::uuidToString renders the canonical
        // 8-4-4-4-12 hex string FHIR uses as Patient.id.
        $fhirId = $this->resolveFhirIdForPid($pid);
        if ($fhirId === null) {
            // No row, or uuid not yet populated — fall back to the
            // picker landing page with the pid threaded as a hint.
            $href = $this->moduleWebPath . '/public/?openemr_pid=' . urlencode((string) $pid);
        } else {
            // Deep-link directly to /patient/?id=<uuid> so the user
            // skips the picker. Keep `openemr_pid=<pid>` so the
            // Ask-Co-Pilot button has the numeric pid.
            $href = $this->moduleWebPath . '/public/patient/'
                . '?id=' . urlencode($fhirId)
                . '&openemr_pid=' . urlencode((string) $pid);
        }
        $hrefAttr = htmlspecialchars($href, ENT_QUOTES | ENT_HTML5, 'UTF-8');
        $tabAttr = htmlspecialchars(self::TAB_NAME, ENT_QUOTES | ENT_HTML5, 'UTF-8');
        // Inline JS guards on `window.top.navigateTab` existing — when
        // it does (the demographics page is always loaded inside the
        // OpenEMR frameset in normal use), we route through it and
        // suppress the default anchor navigation. When it doesn't, the
        // anchor behavior is the fallback. `try/catch` so a same-origin
        // cross-frame failure (e.g. rare iframe-isolation edge cases)
        // still gracefully falls back instead of throwing into the page.
        $onclick = "try{if(window.top&&typeof window.top.navigateTab==='function'){window.top.navigateTab(this.href,'$tabAttr');return false;}}catch(e){}return true;";
        $onclickAttr = htmlspecialchars($onclick, ENT_QUOTES | ENT_HTML5, 'UTF-8');
        // Inline-styled so the button shows up regardless of whether
        // the demographics page's stylesheets are present yet (the
        // RenderEvent dispatch fires before the section list's CSS may
        // be fully loaded). Co-Pilot uses the same self-contained
        // styling pattern for its in-page injections.
        echo '<div class="oe-modern-dashboard-launcher" '
            . 'style="margin: 8px 0; display: flex; gap: 8px; align-items: center;">'
            . '<a href="' . $hrefAttr . '" '
            . 'class="btn btn-outline-primary btn-sm" '
            . 'target="' . $tabAttr . '" '
            . 'onclick="' . $onclickAttr . '" '
            . 'rel="noopener" '
            . 'style="font-weight: 500;">'
            . xlt('Open in Modern Dashboard')
            . '</a>'
            . '<small style="color: #6c757d;">' . xlt('Next-generation patient view (beta).') . '</small>'
            . '</div>';
        return $event;
    }

    /**
     * Resolve OpenEMR `pid` → FHIR Patient.id (UUID string) by reading
     * `patient_data.uuid` directly. Returns null when the patient row
     * has no UUID populated yet (legacy data); the caller falls back
     * to the picker landing page in that case.
     *
     * Uses `sqlQuery` from `library/sql.inc.php` — globally available
     * inside an OpenEMR PHP request.
     */
    private function resolveFhirIdForPid(int $pid): ?string
    {
        // sqlQuery is the legacy ADODB-style helper that's pulled into
        // global scope by OpenEMR's bootstrap. It returns null when
        // there is no matching row, or an associative array of one row.
        if (!function_exists('sqlQuery')) {
            // Defensive fallback — the dispatch site loads
            // library/sql.inc.php before calling listeners, so this
            // path should be unreachable in production. Log and bail.
            error_log('[modern-dashboard] sqlQuery() unavailable — pid → uuid resolution skipped');
            return null;
        }
        $row = sqlQuery('SELECT uuid FROM patient_data WHERE pid = ? LIMIT 1', [$pid]);
        if (!is_array($row) || empty($row['uuid'])) {
            return null;
        }
        try {
            $uuidString = UuidRegistry::uuidToString($row['uuid']);
        } catch (\Throwable $err) {
            error_log('[modern-dashboard] UuidRegistry::uuidToString failed for pid=' . $pid . ': ' . $err->getMessage());
            return null;
        }
        // UuidRegistry returns the canonical 8-4-4-4-12 form; sanity
        // check the shape so a malformed row never makes it onto the
        // URL the SPA will try to query FHIR with.
        if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i', $uuidString) !== 1) {
            return null;
        }
        return $uuidString;
    }
}
