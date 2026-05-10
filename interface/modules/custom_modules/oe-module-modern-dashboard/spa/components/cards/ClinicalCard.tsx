/**
 * Shared shell for the clinical cards (Allergies, Problems, Meds,
 * Prescriptions, CareTeam, Encounters). Renders the four UI states:
 *
 *   - loading    → skeleton
 *   - error      → message + retry button
 *   - empty      → "No X on record" message
 *   - data       → caller-provided children
 *
 * Cards are **collapsed by default**: the header shows the entry count
 * and an expand toggle. Clicking the toggle reveals the row list.
 * Rationale: a six-card grid stuffed with 10+ encounters and a long
 * problem list overflows the viewport; a clinician scanning for a
 * specific surface gets a one-line preview per card and expands the
 * one they care about.
 *
 * Per-card components stay tiny: they pick the FHIR resource type,
 * project Bundle entries to display rows, and let this shell handle
 * the loading / empty / error chrome plus the collapse mechanics.
 *
 * @package   ModernDashboard
 */
'use client';

import { useState, type ReactNode } from 'react';

const cardStyle: React.CSSProperties = {
    border: '1px solid #dee2e6',
    borderRadius: 12,
    padding: '16px 20px',
    background: '#ffffff',
    boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
};

const headerRowStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
};

const titleStyle: React.CSSProperties = {
    margin: 0,
    fontSize: 16,
    fontWeight: 600,
    color: '#212529',
    display: 'flex',
    alignItems: 'baseline',
    gap: 8,
};

const countBadgeStyle: React.CSSProperties = {
    fontSize: 12,
    fontWeight: 500,
    color: '#6c757d',
    background: '#f1f3f5',
    borderRadius: 999,
    padding: '2px 8px',
};

const expandButtonStyle: React.CSSProperties = {
    background: 'transparent',
    border: '1px solid #dee2e6',
    borderRadius: 6,
    padding: '4px 10px',
    fontSize: 12,
    color: '#495057',
    cursor: 'pointer',
};

const skeletonRowStyle: React.CSSProperties = {
    height: 14,
    background: '#f1f3f5',
    borderRadius: 4,
    margin: '8px 0',
};

const emptyStyle: React.CSSProperties = {
    color: '#6c757d',
    fontStyle: 'italic',
    margin: '12px 0 0',
    fontSize: 13,
};

const errorStyle: React.CSSProperties = {
    color: '#842029',
    background: '#fff5f5',
    border: '1px solid #f5c2c7',
    borderRadius: 8,
    padding: '8px 12px',
    marginTop: 12,
    fontSize: 13,
};

/**
 * How many rows are visible by default on a card. Rows beyond the
 * collapsed limit are hidden until the user clicks "Show all". A
 * card with ≤ COLLAPSED_LIMIT rows shows everything immediately and
 * hides the toggle entirely.
 */
const COLLAPSED_LIMIT = 5;

interface EditLink {
    readonly href: string;
    /** Tab-strip target name OpenEMR uses (`pat` for patient frame,
     *  `enc` for encounter, etc.). Defaults to `pat`. */
    readonly tab?: string;
    /** Optional label override. Defaults to "Edit". */
    readonly label?: string;
}

interface ClinicalCardProps<T> {
    /** Card title (e.g. "Allergies", "Problems"). */
    readonly title: string;
    /** Test id stem — `${testId}-card`, `${testId}-loading`, etc. */
    readonly testId: string;
    /** Loading flag from React Query. */
    readonly isLoading: boolean;
    /** Error from React Query, or null. */
    readonly error: unknown;
    /** Retry callback wired to React Query's refetch. */
    readonly onRetry: () => void;
    /** Bundle-projected rows; empty array → empty-state. */
    readonly rows: ReadonlyArray<T>;
    /** Renders one row; called per-element when rows.length > 0. */
    readonly renderRow: (row: T, index: number) => ReactNode;
    /** Optional message override for the empty state. */
    readonly emptyMessage?: string;
    /** Edit anchor — when provided, renders a link in the card
     *  header that hands the user off to the classic-dashboard edit
     *  page via OpenEMR's tab strip (top.navigateTab). Without this,
     *  the card has no Edit button. */
    readonly edit?: EditLink;
}

export function ClinicalCard<T>(props: ClinicalCardProps<T>) {
    const [expanded, setExpanded] = useState(false);
    const total = props.rows.length;
    const hasRows = total > 0;
    const overflow = total > COLLAPSED_LIMIT;
    const visible = expanded || !overflow ? props.rows : props.rows.slice(0, COLLAPSED_LIMIT);
    const editTab = props.edit?.tab ?? 'pat';
    return (
        <section
            data-testid={`${props.testId}-card`}
            data-expanded={expanded ? 'true' : 'false'}
            aria-labelledby={`${props.testId}-title`}
            style={cardStyle}
        >
            <div style={headerRowStyle}>
                <h3 id={`${props.testId}-title`} style={titleStyle}>
                    <span>{props.title}</span>
                    {hasRows && (
                        <span data-testid={`${props.testId}-count`} style={countBadgeStyle}>
                            {total}
                        </span>
                    )}
                </h3>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    {props.edit && (
                        <a
                            data-testid={`${props.testId}-edit`}
                            href={props.edit.href}
                            target={editTab}
                            onClick={(e) => {
                                // Prefer OpenEMR's tab strip when the SPA is
                                // loaded inside the EHR frame; fall back to
                                // the default anchor behavior otherwise.
                                const top = (e.currentTarget.ownerDocument?.defaultView?.top ?? null) as
                                    | (Window & { navigateTab?: (url: string, tab: string) => void })
                                    | null;
                                try {
                                    if (top && typeof top.navigateTab === 'function') {
                                        top.navigateTab(props.edit!.href, editTab);
                                        e.preventDefault();
                                    }
                                } catch {
                                    /* graceful fallback to anchor default */
                                }
                            }}
                            rel="noopener"
                            style={{
                                ...expandButtonStyle,
                                textDecoration: 'none',
                                color: '#1a6dbf',
                                borderColor: '#bcdcff',
                                background: '#f0f7ff',
                            }}
                        >
                            {props.edit.label ?? 'Edit'}
                        </a>
                    )}
                    {hasRows && overflow && (
                        <button
                            type="button"
                            data-testid={`${props.testId}-toggle`}
                            aria-expanded={expanded}
                            aria-controls={`${props.testId}-list`}
                            onClick={() => setExpanded((e) => !e)}
                            style={expandButtonStyle}
                        >
                            {expanded ? 'Show less' : `Show all (${total})`}
                        </button>
                    )}
                </div>
            </div>
            {props.isLoading && (
                <div data-testid={`${props.testId}-loading`} aria-busy="true">
                    <div style={{ ...skeletonRowStyle, width: '60%' }} />
                    <div style={{ ...skeletonRowStyle, width: '40%' }} />
                </div>
            )}
            {!props.isLoading && props.error !== null && props.error !== undefined && (
                <div role="alert" data-testid={`${props.testId}-error`} style={errorStyle}>
                    Could not load {props.title.toLowerCase()}.
                    <button
                        type="button"
                        onClick={props.onRetry}
                        style={{
                            marginLeft: 12,
                            padding: '4px 10px',
                            borderRadius: 6,
                            border: '1px solid #842029',
                            background: 'transparent',
                            color: '#842029',
                            cursor: 'pointer',
                        }}
                    >
                        Retry
                    </button>
                </div>
            )}
            {!props.isLoading && (props.error === null || props.error === undefined) && !hasRows && (
                <p data-testid={`${props.testId}-empty`} style={emptyStyle}>
                    {props.emptyMessage ?? `No ${props.title.toLowerCase()} on record.`}
                </p>
            )}
            {hasRows && (
                <ul
                    id={`${props.testId}-list`}
                    data-testid={`${props.testId}-list`}
                    style={{ listStyle: 'none', padding: 0, margin: '12px 0 0' }}
                >
                    {visible.map((row, index) => (
                        <li
                            key={index}
                            data-testid={`${props.testId}-item`}
                            style={{
                                padding: '8px 0',
                                borderBottom: index < visible.length - 1 ? '1px solid #f1f3f5' : 'none',
                                fontSize: 14,
                            }}
                        >
                            {props.renderRow(row, index)}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
}

/** Project a Bundle's entry array down to its resources, filtered by type. */
export function projectBundle<T extends { resourceType: string }>(
    bundle: { entry?: ReadonlyArray<{ resource?: unknown }> } | undefined,
    resourceType: T['resourceType'],
): T[] {
    const entries = bundle?.entry ?? [];
    const out: T[] = [];
    for (const e of entries) {
        const r = e.resource as T | undefined;
        if (r && r.resourceType === resourceType) out.push(r);
    }
    return out;
}
