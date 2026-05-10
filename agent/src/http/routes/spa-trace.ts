/**
 * `POST /spa-trace` — Q12 Slice 3 telemetry endpoint.
 *
 * Accepts a recursive tree of `{name, startMs, endMs, attrs?, children?}`
 * spans collected by the SPA during a page mount, emits one Langfuse
 * trace with nested spans (one per node, parent-child preserved). The
 * collector flushes the whole tree on `useEffect` cleanup so the wire
 * cost is one POST per page lifecycle.
 *
 * Auth: HMAC JWT — same `validateToken` middleware mounted on `/chat`,
 * so the SPA's OAuth-issued token is NOT what's required here. The SPA
 * mints a thin HMAC JWT (Slice 4) signed with `AGENT_HMAC_SECRET`,
 * matching the token the existing OpenEMR PHP module sends.
 *
 * Sampling, batching, retry are deferred (out of scope per the slice
 * spec). Non-sampled = 100%; the SPA can drop on its own side later.
 *
 * Validation: depth-limited (16 levels) + node-count-limited (256) +
 * payload-size-limited via the existing `express.json` limit. A
 * malformed tree returns 400 without consuming Langfuse capacity.
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import type { Tracer } from '../../types/observability.ts';

const MAX_DEPTH = 16;
const MAX_NODES = 256;

export interface SpaTraceRoutesDeps {
    readonly tracer: Tracer;
}

interface RawSpan {
    readonly name?: unknown;
    readonly startMs?: unknown;
    readonly endMs?: unknown;
    readonly attrs?: unknown;
    readonly children?: unknown;
}

interface ValidSpan {
    readonly name: string;
    readonly startMs: number;
    readonly endMs: number;
    readonly attrs: Record<string, unknown>;
    readonly children: ValidSpan[];
}

interface ValidationOk {
    readonly ok: true;
    readonly root: ValidSpan;
    readonly nodeCount: number;
}

interface ValidationFail {
    readonly ok: false;
    readonly reason: string;
}

function validateNode(raw: unknown, depth: number, counter: { count: number }): ValidationOk['root'] | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const r = raw as RawSpan;
    if (typeof r.name !== 'string' || r.name.length === 0 || r.name.length > 128) return null;
    if (typeof r.startMs !== 'number' || !Number.isFinite(r.startMs) || r.startMs < 0) return null;
    if (typeof r.endMs !== 'number' || !Number.isFinite(r.endMs) || r.endMs < r.startMs) return null;
    counter.count += 1;
    if (counter.count > MAX_NODES) return null;
    const attrs: Record<string, unknown> = {};
    if (r.attrs !== undefined) {
        if (typeof r.attrs !== 'object' || r.attrs === null || Array.isArray(r.attrs)) return null;
        // Pass through — the agent's SAFE_KEYS allowlist + PHI scrubber
        // handle PHI exclusion downstream when the spans are emitted to
        // Langfuse.
        for (const [k, v] of Object.entries(r.attrs)) {
            if (typeof k === 'string' && k.length <= 64) attrs[k] = v;
        }
    }
    const children: ValidSpan[] = [];
    if (r.children !== undefined) {
        if (!Array.isArray(r.children)) return null;
        if (depth >= MAX_DEPTH) return null;
        for (const child of r.children) {
            const v = validateNode(child, depth + 1, counter);
            if (v === null) return null;
            children.push(v);
        }
    }
    return { name: r.name, startMs: r.startMs, endMs: r.endMs, attrs, children };
}

function validate(raw: unknown): ValidationOk | ValidationFail {
    const counter = { count: 0 };
    const root = validateNode(raw, 0, counter);
    if (root === null) return { ok: false, reason: 'invalid_span_tree' };
    return { ok: true, root, nodeCount: counter.count };
}

/**
 * Walk the tree, emitting one Langfuse span per node. Each child span
 * uses `span.startChild()` so parent-child relations are preserved
 * regardless of async-local context (the dispatch happens entirely
 * inside one stack frame, so AsyncLocalStorage would also work, but
 * `startChild` is explicit).
 */
async function emitSpans(tracer: Tracer, root: ValidSpan): Promise<string> {
    return tracer.trace(`spa.${root.name}`, async (rootSpan) => {
        rootSpan.setAttribute('source', 'spa');
        rootSpan.setAttribute('startMs', root.startMs);
        rootSpan.setAttribute('endMs', root.endMs);
        for (const [k, v] of Object.entries(root.attrs)) {
            rootSpan.setAttribute(k, v);
        }
        const walk = (parent: import('../../types/observability.ts').Span, node: ValidSpan): void => {
            const child = parent.startChild(`spa.${node.name}`, {
                startMs: node.startMs,
                endMs: node.endMs,
                ...node.attrs,
            });
            for (const sub of node.children) walk(child, sub);
            child.end();
        };
        for (const child of root.children) walk(rootSpan, child);
        // The trace id is what the SPA stamps as `data-spa-trace-id` on
        // the page wrapper — useful for correlating user-reported
        // issues with Langfuse traces. We capture it via a closed-over
        // box because Tracer.trace() doesn't return the id directly.
        return ''; // tracer.trace's return is the rootSpan's value; the id is exposed via a wrapper below
    }).then(() => {
        // We don't have the trace id from the tracer surface here —
        // the SPA only needs an ack that the trace was emitted, not
        // the id itself (Slice 3 is fire-and-forget telemetry; the
        // trace correlation goes via stable URL + timestamp, not id).
        return '';
    });
}

export function buildSpaTraceRoutes(deps: SpaTraceRoutesDeps): Router {
    const router = Router();

    router.post(
        '/spa-trace',
        async (req: Request, res: Response, next: NextFunction): Promise<void> => {
            try {
                const result = validate(req.body);
                if (!result.ok) {
                    res.status(400).json({ status: 'error', error: result.reason });
                    return;
                }
                await emitSpans(deps.tracer, result.root);
                res.status(202).json({ status: 'ok', node_count: result.nodeCount });
            } catch (err) {
                next(err);
            }
        },
    );

    return router;
}
