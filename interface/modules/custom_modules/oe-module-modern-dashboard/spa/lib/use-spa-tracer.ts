/**
 * `useSpaTracer` — React hook wrapping the per-mount span collector.
 *
 * Auto-flushes the trace tree to the agent's `/spa-trace` endpoint
 * when the component unmounts. Sub-components inside the same mount
 * can `start()` child spans on the returned tracer.
 *
 * @package   ModernDashboard
 */
'use client';

import { useEffect, useRef } from 'react';

import { buildSpaTracer, type SpaTracer } from './spa-trace';

const SPA_TRACE_ENDPOINT =
    (process.env['NEXT_PUBLIC_AGENT_BASE_URL'] ?? 'http://localhost:3000') + '/spa-trace';

export function useSpaTracer(rootName: string, rootAttrs?: Record<string, unknown>): SpaTracer {
    // The tracer is mount-scoped — held in a ref so re-renders don't
    // discard the in-flight span tree. useState would also work but
    // ref makes the "single instance per mount" intent obvious.
    const ref = useRef<SpaTracer | null>(null);
    if (ref.current === null) {
        ref.current = buildSpaTracer({
            rootName,
            ...(rootAttrs !== undefined ? { rootAttrs } : {}),
            endpoint: SPA_TRACE_ENDPOINT,
        });
        // Expose flush() on window for the Slice-3 smoke (and manual
        // dev poking). Browser environments don't always honour
        // `fetch({ keepalive: true })` during page-unload, so the
        // smoke prefers an explicit flush call. No security risk —
        // window.__spaTracerFlush only sends already-collected
        // client-side spans the page would have flushed anyway.
        if (typeof window !== 'undefined') {
            (window as unknown as { __spaTracerFlush?: () => Promise<void> }).__spaTracerFlush =
                () => ref.current!.flush();
        }
    }
    useEffect(() => {
        const tracer = ref.current;
        return () => {
            // Fire-and-forget: telemetry must never block unmount.
            // The keepalive flag in spa-trace.ts is a best-effort
            // backup; the smoke calls window.__spaTracerFlush()
            // explicitly for determinism.
            void tracer?.flush();
        };
        // Empty deps — flush exactly once on unmount.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return ref.current;
}
