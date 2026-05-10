/**
 * `SpaTracerProvider` — a per-page-mount tracer exposed via React context.
 *
 * Each top-level page wraps its content in `<SpaTracerProvider rootName=...>`.
 * Hooks below the provider (especially `useFhirSearch` / `usePatient` /
 * `useTokenSpan`) pull the live tracer out of context and attach child
 * spans for every FHIR fetch and every auth-layer mint.
 *
 * The collected tree flushes on unmount via `POST /spa-trace`. The
 * agent walks the tree and emits one Langfuse trace with nested spans —
 * see `agent/src/http/routes/spa-trace.ts`.
 *
 * @package   ModernDashboard
 */
'use client';

import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from 'react';

import { buildSpaTracer, type SpaTracer } from './spa-trace';
import { _getCurrentTokenForTests } from './oauth';

const SpaTracerContext = createContext<SpaTracer | null>(null);

const SPA_TRACE_ENDPOINT =
    (process.env['NEXT_PUBLIC_AGENT_BASE_URL'] ?? 'http://localhost:3000') + '/spa-trace';

interface SpaTracerProviderProps {
    /** Root span name — typically the route, e.g. `page.patient`. */
    readonly rootName: string;
    /** Attributes attached to the root span (route, ids, etc.). */
    readonly rootAttrs?: Record<string, unknown>;
    readonly children: ReactNode;
}

export function SpaTracerProvider(props: SpaTracerProviderProps) {
    // The tracer is mount-scoped — held in a ref so re-renders don't
    // discard the in-flight span tree. The reference stays stable
    // across re-renders so context consumers do not re-resolve.
    const ref = useRef<SpaTracer | null>(null);
    if (ref.current === null) {
        ref.current = buildSpaTracer({
            rootName: props.rootName,
            ...(props.rootAttrs !== undefined ? { rootAttrs: props.rootAttrs } : {}),
            endpoint: SPA_TRACE_ENDPOINT,
        });
        // Expose flush() on window for the smoke (and manual dev poking).
        if (typeof window !== 'undefined') {
            (window as unknown as { __spaTracerFlush?: () => Promise<void> }).__spaTracerFlush =
                () => ref.current!.flush();
            // Test seam — the trace-to-FHIR smoke reads the SPA's
            // current OAuth access token to issue ground-truth FHIR
            // calls without needing a separate test-side mint.
            (window as unknown as { __mdashGetAccessToken?: () => string | null }).__mdashGetAccessToken =
                _getCurrentTokenForTests;
        }
    }
    useEffect(() => {
        const tracer = ref.current;
        return () => {
            void tracer?.flush();
        };
        // Empty deps — flush exactly once on unmount.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return (
        <SpaTracerContext.Provider value={ref.current}>
            {props.children}
        </SpaTracerContext.Provider>
    );
}

/**
 * Hook into the page's tracer. Returns null when called outside a
 * provider — callers should treat null as "tracing disabled" and
 * proceed without instrumentation.
 */
export function useSpaTracerContext(): SpaTracer | null {
    return useContext(SpaTracerContext);
}

/**
 * Hook variant that auto-starts a child span on mount and ends it on
 * unmount. Useful for cards that want a "card.allergies" span around
 * their lifecycle. Returns the started span handle so callers can
 * setAttribute() on it.
 */
export function useChildSpan(name: string, attrs?: Record<string, unknown>): void {
    const tracer = useContext(SpaTracerContext);
    // Memoize attrs so we don't open a new span on every re-render.
    const stableAttrs = useMemo(() => attrs ?? {}, [JSON.stringify(attrs ?? {})]);
    useEffect(() => {
        if (tracer === null) return;
        const span = tracer.start(name, stableAttrs);
        return () => span.end();
    }, [tracer, name, stableAttrs]);
}
