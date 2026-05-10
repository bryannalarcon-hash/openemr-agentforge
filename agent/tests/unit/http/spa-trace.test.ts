/**
 * Unit tests for `POST /spa-trace`.
 *
 * Pins:
 *   - Recursive validation (depth + node-count limits, malformed
 *     trees rejected with 400).
 *   - Tracer wiring — one root trace per request, child spans with
 *     `startMs` / `endMs` attrs preserved, parent-child shape.
 *   - Auth: when mounted on the protected router, requests without a
 *     valid HMAC bearer get rejected (covered by the existing
 *     `buildAuthMiddleware` test surface; here we re-verify route-
 *     level wiring by mounting WITHOUT auth and confirming the
 *     handler still validates input shape).
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import express from 'express';
import request from 'supertest';

import { buildSpaTraceRoutes } from '../../../src/http/routes/spa-trace.ts';
import type { Span, Tracer } from '../../../src/types/observability.ts';

interface RecordedSpan {
    name: string;
    attrs: Record<string, unknown>;
    setAttributes: Record<string, unknown>;
    children: RecordedSpan[];
    parent: RecordedSpan | null;
}

function recordingTracer(): { tracer: Tracer; spans: RecordedSpan[] } {
    const spans: RecordedSpan[] = [];
    const buildSpan = (record: RecordedSpan): Span => ({
        setAttribute(key, value) { record.setAttributes[key] = value; },
        setStatus() { /* noop */ },
        end() { /* noop */ },
        startChild(name, attrs) {
            const child: RecordedSpan = {
                name,
                attrs: { ...(attrs ?? {}) },
                setAttributes: {},
                children: [],
                parent: record,
            };
            record.children.push(child);
            spans.push(child);
            return buildSpan(child);
        },
    });
    const tracer: Tracer = {
        startSpan(name, attrs) {
            const record: RecordedSpan = { name, attrs: { ...(attrs ?? {}) }, setAttributes: {}, children: [], parent: null };
            spans.push(record);
            return buildSpan(record);
        },
        async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
            const record: RecordedSpan = { name, attrs: {}, setAttributes: {}, children: [], parent: null };
            spans.push(record);
            return fn(buildSpan(record));
        },
        async span<T>(name: string, fn: (span: Span) => Promise<T>, attrs?: Record<string, unknown>): Promise<T> {
            const record: RecordedSpan = { name, attrs: { ...(attrs ?? {}) }, setAttributes: {}, children: [], parent: null };
            spans.push(record);
            return fn(buildSpan(record));
        },
    };
    return { tracer, spans };
}

function makeApp(tracer: Tracer) {
    const app = express();
    app.use(express.json({ limit: '256kb' }));
    app.use(buildSpaTraceRoutes({ tracer }));
    return app;
}

test('POST /spa-trace: happy path emits one root + nested children with the supplied times', async () => {
    const { tracer, spans } = recordingTracer();
    const app = makeApp(tracer);
    const tree = {
        name: 'page-mount',
        startMs: 1000,
        endMs: 1500,
        attrs: { route: '/patient', patientId: 'p-test' },
        children: [
            {
                name: 'fhir.Patient',
                startMs: 1010,
                endMs: 1200,
                attrs: { resourceType: 'Patient' },
            },
            {
                name: 'render.PatientHeader',
                startMs: 1210,
                endMs: 1480,
                children: [
                    { name: 'paint.firstFrame', startMs: 1220, endMs: 1235 },
                ],
            },
        ],
    };
    const res = await request(app).post('/spa-trace').send(tree);
    assert.equal(res.status, 202);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.node_count, 4); // root + 2 children + 1 grandchild

    const root = spans.find((s) => s.name === 'spa.page-mount');
    assert.ok(root, 'spa.page-mount root span must be emitted');
    assert.equal(root!.setAttributes['source'], 'spa');
    assert.equal(root!.setAttributes['startMs'], 1000);
    assert.equal(root!.setAttributes['endMs'], 1500);
    assert.equal(root!.setAttributes['route'], '/patient');

    // The two top-level children attach to the root.
    const fhirSpan = spans.find((s) => s.name === 'spa.fhir.Patient');
    const renderSpan = spans.find((s) => s.name === 'spa.render.PatientHeader');
    assert.ok(fhirSpan && renderSpan);
    assert.equal(fhirSpan!.parent?.name, 'spa.page-mount');
    assert.equal(renderSpan!.parent?.name, 'spa.page-mount');
    assert.equal(fhirSpan!.attrs['resourceType'], 'Patient');

    const paintSpan = spans.find((s) => s.name === 'spa.paint.firstFrame');
    assert.ok(paintSpan);
    assert.equal(paintSpan!.parent?.name, 'spa.render.PatientHeader');
});

test('POST /spa-trace: rejects malformed body (400 invalid_span_tree)', async () => {
    const { tracer } = recordingTracer();
    const app = makeApp(tracer);
    const cases: Array<[unknown, string]> = [
        [{}, 'no name'],
        [{ name: 'x', startMs: 'not-a-number', endMs: 1 }, 'startMs not number'],
        [{ name: 'x', startMs: 100, endMs: 50 }, 'endMs < startMs'],
        [{ name: '', startMs: 0, endMs: 1 }, 'empty name'],
        [{ name: 'x', startMs: 0, endMs: 1, children: 'not-an-array' }, 'children not array'],
        [{ name: 'x', startMs: 0, endMs: 1, attrs: 'not-an-object' }, 'attrs not object'],
    ];
    for (const [body, label] of cases) {
        const res = await request(app).post('/spa-trace').send(body as object);
        assert.equal(res.status, 400, `${label}: expected 400, got ${res.status}`);
        assert.equal(res.body.error, 'invalid_span_tree');
    }
});

test('POST /spa-trace: enforces max depth (16 levels)', async () => {
    const { tracer } = recordingTracer();
    const app = makeApp(tracer);
    // Build a 20-deep chain — each child has one child.
    const buildChain = (n: number): unknown => {
        let leaf: unknown = { name: `lvl${n}`, startMs: 0, endMs: 1 };
        for (let i = n - 1; i >= 0; i -= 1) {
            leaf = { name: `lvl${i}`, startMs: 0, endMs: 1, children: [leaf] };
        }
        return leaf;
    };
    const res = await request(app).post('/spa-trace').send(buildChain(20) as object);
    assert.equal(res.status, 400);
});

test('POST /spa-trace: enforces max node count (256)', async () => {
    const { tracer } = recordingTracer();
    const app = makeApp(tracer);
    const children = [];
    for (let i = 0; i < 300; i += 1) {
        children.push({ name: `c${i}`, startMs: 0, endMs: 1 });
    }
    const tree = { name: 'root', startMs: 0, endMs: 100, children };
    const res = await request(app).post('/spa-trace').send(tree);
    assert.equal(res.status, 400);
});

test('POST /spa-trace: leaf node with no children is accepted', async () => {
    const { tracer, spans } = recordingTracer();
    const app = makeApp(tracer);
    const res = await request(app).post('/spa-trace').send({
        name: 'just-the-root', startMs: 5, endMs: 6,
    });
    assert.equal(res.status, 202);
    assert.equal(res.body.node_count, 1);
    assert.ok(spans.find((s) => s.name === 'spa.just-the-root'));
});
