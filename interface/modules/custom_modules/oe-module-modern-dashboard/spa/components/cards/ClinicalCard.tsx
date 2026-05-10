/**
 * Shared shell for the clinical cards (Allergies, Problems, Meds,
 * Prescriptions, CareTeam, Encounters). Renders the four UI states:
 *
 *   - loading    → skeleton
 *   - error      → message + retry button
 *   - empty      → "No X on record" message
 *   - data       → caller-provided children
 *
 * Per-card components stay tiny: they pick the FHIR resource type,
 * project Bundle entries to display rows, and let this shell handle
 * the loading / empty / error chrome. DRY across six surfaces.
 *
 * @package   ModernDashboard
 */
'use client';

import type { ReactNode } from 'react';

const cardStyle: React.CSSProperties = {
    border: '1px solid #dee2e6',
    borderRadius: 12,
    padding: '20px 24px',
    background: '#ffffff',
    boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
};

const titleStyle: React.CSSProperties = {
    margin: 0,
    fontSize: 16,
    fontWeight: 600,
    color: '#212529',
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
}

export function ClinicalCard<T>(props: ClinicalCardProps<T>) {
    return (
        <section
            data-testid={`${props.testId}-card`}
            aria-labelledby={`${props.testId}-title`}
            style={cardStyle}
        >
            <h3 id={`${props.testId}-title`} style={titleStyle}>{props.title}</h3>
            {props.isLoading && (
                <div data-testid={`${props.testId}-loading`} aria-busy="true">
                    <div style={{ ...skeletonRowStyle, width: '60%' }} />
                    <div style={{ ...skeletonRowStyle, width: '40%' }} />
                    <div style={{ ...skeletonRowStyle, width: '70%' }} />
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
            {!props.isLoading && (props.error === null || props.error === undefined) && props.rows.length === 0 && (
                <p data-testid={`${props.testId}-empty`} style={emptyStyle}>
                    {props.emptyMessage ?? `No ${props.title.toLowerCase()} on record.`}
                </p>
            )}
            {!props.isLoading && (props.error === null || props.error === undefined) && props.rows.length > 0 && (
                <ul
                    data-testid={`${props.testId}-list`}
                    style={{ listStyle: 'none', padding: 0, margin: '12px 0 0' }}
                >
                    {props.rows.map((row, index) => (
                        <li
                            key={index}
                            data-testid={`${props.testId}-item`}
                            style={{
                                padding: '8px 0',
                                borderBottom: index < props.rows.length - 1 ? '1px solid #f1f3f5' : 'none',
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
