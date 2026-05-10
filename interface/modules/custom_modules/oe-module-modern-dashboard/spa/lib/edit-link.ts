/**
 * Helper that produces an edit-link descriptor for a clinical card.
 *
 * Each card hands off to the OpenEMR classic-dashboard edit page for
 * the same surface (allergies, problems, meds, prescriptions,
 * encounters, etc.). The classic pages key off `$_SESSION['pid']`, so
 * we thread `set_pid=<pid>` into the URL — OpenEMR's URL-handler
 * (called by `interface/patient_file/summary/setpid.php` upstream)
 * sets the active patient before rendering.
 *
 * The card invokes the link via `top.navigateTab(href, tab)` so the
 * page loads inside OpenEMR's tab strip rather than a new browser
 * window. `tab='pat'` is OpenEMR's patient frame target.
 *
 * @package   ModernDashboard
 */

export interface EditLink {
    readonly href: string;
    /** Tab name OpenEMR's `navigateTab` opens with. `'pat'` = patient
     *  frame, `'enc'` = encounter frame. */
    readonly tab?: string;
    readonly label?: string;
}

/**
 * Build an edit-link href that:
 *   - Carries the user-visible classic-dashboard URL.
 *   - Prepends `set_pid=<pid>` so OpenEMR sets the session pid
 *     before rendering. Skipped when no pid is known.
 */
export function editLinkForPid(baseUrl: string, openemrPid?: string | null, tab?: string): EditLink | undefined {
    if (openemrPid === undefined || openemrPid === null || openemrPid === '') {
        // No pid means we'd land on whichever patient happened to be
        // current in the OpenEMR session — surprising. Hide the
        // button entirely until the SPA has a pid in scope.
        return undefined;
    }
    const sep = baseUrl.includes('?') ? '&' : '?';
    const href = `${baseUrl}${sep}set_pid=${encodeURIComponent(openemrPid)}`;
    return tab !== undefined ? { href, tab } : { href };
}
