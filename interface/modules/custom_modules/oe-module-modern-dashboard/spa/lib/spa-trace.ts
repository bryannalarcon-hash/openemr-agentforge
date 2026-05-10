/**
 * Browser-side span collector. Buffers `{name, startMs, endMs, attrs?,
 * children?}` nodes during a page mount and flushes the whole tree to
 * the agent's `POST /spa-trace` on `useEffect` cleanup.
 *
 * No third-party tracing lib here — Slice 3's spec is "one nested span
 * tree per page mount". A 60-line collector is exactly what that
 * needs; pulling in OpenTelemetry would be over-engineering for the
 * surface area.
 *
 * Usage (Slice 3 wires this into PatientHeader; later cards reuse):
 *
 *   const tracer = useSpaTracer('page-mount', { route: '/patient', id });
 *   const span = tracer.start('fhir.Patient', { resourceType: 'Patient' });
 *   await fetchPatient(id);
 *   span.end();
 *
 * The hook auto-flushes on unmount.
 *
 * @package   ModernDashboard
 */

export interface CollectedSpan {
    readonly name: string;
    readonly startMs: number;
    endMs: number;
    readonly attrs: Record<string, unknown>;
    readonly children: CollectedSpan[];
}

export interface SpanHandle {
    end(): void;
    setAttribute(key: string, value: unknown): void;
    /** Open a child span under this one. Sub-spans do not auto-end. */
    startChild(name: string, attrs?: Record<string, unknown>): SpanHandle;
}

export interface SpaTracer {
    /** Open a span attached to the root. Caller must call `end()`. */
    start(name: string, attrs?: Record<string, unknown>): SpanHandle;
    /** Stop accepting new spans + flush to the agent. Idempotent. */
    flush(): Promise<void>;
}

interface BuildOptions {
    readonly rootName: string;
    readonly rootAttrs?: Record<string, unknown>;
    readonly endpoint: string;
    /** Optional bearer token for the protected /spa-trace endpoint. */
    readonly getToken?: () => Promise<string | null>;
    readonly fetchImpl?: typeof fetch;
    readonly nowMs?: () => number;
}

function buildHandle(node: CollectedSpan): SpanHandle {
    return {
        end() {
            node.endMs = performance.now();
        },
        setAttribute(key, value) {
            node.attrs[key] = value;
        },
        startChild(name, attrs) {
            const child: CollectedSpan = {
                name,
                startMs: performance.now(),
                endMs: -1,
                attrs: { ...(attrs ?? {}) },
                children: [],
            };
            node.children.push(child);
            return buildHandle(child);
        },
    };
}

/** Build an in-memory tracer. Call `flush()` exactly once at unmount. */
export function buildSpaTracer(opts: BuildOptions): SpaTracer {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const now = opts.nowMs ?? (() => performance.now());
    const root: CollectedSpan = {
        name: opts.rootName,
        startMs: now(),
        endMs: -1,
        attrs: { ...(opts.rootAttrs ?? {}) },
        children: [],
    };
    let flushed = false;

    function pruneOpen(node: CollectedSpan): void {
        if (node.endMs < 0) node.endMs = now();
        for (const child of node.children) pruneOpen(child);
    }

    return {
        start(name, attrs) {
            const child: CollectedSpan = {
                name,
                startMs: now(),
                endMs: -1,
                attrs: { ...(attrs ?? {}) },
                children: [],
            };
            root.children.push(child);
            return buildHandle(child);
        },
        async flush() {
            if (flushed) return;
            flushed = true;
            pruneOpen(root);
            const headers: Record<string, string> = {
                'content-type': 'application/json',
            };
            if (opts.getToken) {
                try {
                    const tok = await opts.getToken();
                    if (tok) headers['authorization'] = `Bearer ${tok}`;
                } catch {
                    /* swallow — telemetry is best-effort */
                }
            }
            try {
                await fetchImpl(opts.endpoint, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(root),
                    keepalive: true, // survives page unload
                });
            } catch {
                /* swallow — telemetry is fire-and-forget */
            }
        },
    };
}
