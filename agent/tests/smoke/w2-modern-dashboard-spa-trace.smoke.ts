/**
 * W2 — Q12 Slice 3 — SPA telemetry lands in Langfuse.
 *
 * Drives the SPA at `/patient/?id=<uuid>`, lets the PatientHeader
 * mount + fetch + unmount, then polls Langfuse for the resulting
 * trace. Asserts:
 *   - One trace named `spa.patient-header.mount` (the rootName from
 *     useSpaTracer in PatientHeader).
 *   - Nested child spans for `fhir.Patient` and `render.PatientHeader`.
 *   - The patientId attribute survives the round trip.
 *
 * Plus a direct-POST contract probe to /spa-trace exercising the
 * 400-on-malformed validation path so the smoke catches regressions
 * in the route's input validation alongside the SPA wiring.
 *
 * Run from agent/:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     LANGFUSE_BASE_URL=http://localhost:3001 \
 *     LANGFUSE_PUBLIC_KEY=pk-lf-local-dev-12345 \
 *     LANGFUSE_SECRET_KEY=sk-lf-local-dev-12345 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-spa-trace.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect } from '@playwright/test';

import { oauthLogin } from './helpers/oauth-login';

const AGENT_BASE_URL = process.env['AGENT_BASE_URL'] ?? 'http://localhost:3000';
const SPA_TRACE_URL = `${AGENT_BASE_URL}/spa-trace`;
const LANGFUSE_BASE_URL = process.env['LANGFUSE_BASE_URL'] ?? 'http://localhost:3001';
const LANGFUSE_PUBLIC_KEY = process.env['LANGFUSE_PUBLIC_KEY'] ?? 'pk-lf-local-dev-12345';
const LANGFUSE_SECRET_KEY = process.env['LANGFUSE_SECRET_KEY'] ?? 'sk-lf-local-dev-12345';

interface LangfuseTrace { id: string; name?: string; timestamp: string }
interface LangfuseObservation { name?: string; metadata?: Record<string, unknown>; parentObservationId?: string | null }

async function langfuseGet<T>(path: string): Promise<T> {
    const auth = Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64');
    const res = await fetch(`${LANGFUSE_BASE_URL}${path}`, {
        headers: { authorization: `Basic ${auth}` },
    });
    if (!res.ok) throw new Error(`Langfuse ${path} → HTTP ${res.status}`);
    return (await res.json()) as T;
}

test('Q12 Slice 3: PatientHeader mount produces a Langfuse trace with nested SPA spans', async ({ page }) => {
    test.setTimeout(180_000);

    const sinceMs = Date.now();

    // Track outbound POST /spa-trace requests so we can verify the
    // SPA actually flushed (vs. silently dropped the trace).
    const spaTracePosts: Array<{ status: number; bodyBytes: number }> = [];
    page.on('response', async (r) => {
        if (!r.url().includes('/spa-trace')) return;
        if (r.request().method() !== 'POST') return;
        try {
            const body = await r.text();
            spaTracePosts.push({ status: r.status(), bodyBytes: body.length });
        } catch { /* tolerate */ }
    });

    // Drive the real OAuth round-trip then click into a patient.
    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });
    const firstRow = page.locator('[data-testid="picker-row"]').first();
    const patientId = await firstRow.getAttribute('data-patient-id');
    expect(patientId).toBeTruthy();
    await firstRow.click();
    await expect(page.locator('[data-testid="patient-header"]')).toBeVisible({ timeout: 30_000 });

    // Wait for the page's spans to settle (PatientHeader's load + render
    // child spans), then call the dev-exposed flush directly. The
    // browser's fetch({ keepalive: true }) on unload is best-effort
    // and not reliable in Playwright contexts; the explicit flush is
    // deterministic.
    await page.waitForTimeout(500);
    await page.evaluate(async () => {
        const w = window as unknown as { __spaTracerFlush?: () => Promise<void> };
        if (w.__spaTracerFlush) await w.__spaTracerFlush();
    });
    await page.waitForTimeout(2_000);

    expect(
        spaTracePosts.length,
        `SPA must POST to /spa-trace at least once; observed: ${JSON.stringify(spaTracePosts)}`,
    ).toBeGreaterThan(0);
    expect(spaTracePosts[0]!.status).toBe(202);

    // Poll Langfuse for our trace. Ingest is typically <2s but we
    // give it a generous window for the smoke to be non-flaky.
    let foundTrace: LangfuseTrace | null = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        const traces = await langfuseGet<{ data: LangfuseTrace[] }>(
            `/api/public/traces?limit=20`,
        );
        const candidate = traces.data.find((t) => {
            const isRecent = Date.parse(t.timestamp) >= sinceMs;
            // Q15 hoisted the per-mount tracer to a page-level
            // SpaTracerProvider — root span is now `spa.page.patient`
            // (was `spa.patient-header.mount`). Accept either so this
            // smoke survives the rename without a flag day.
            const isPagePatient = (t.name ?? '').includes('page.patient')
                || (t.name ?? '').includes('patient-header.mount');
            return isRecent && isPagePatient;
        });
        if (candidate) {
            foundTrace = candidate;
            break;
        }
        await page.waitForTimeout(1_000);
    }
    expect(
        foundTrace,
        'A Langfuse trace named like "spa.page.patient" must appear within 30s of unmount',
    ).not.toBeNull();

    // Inspect the trace's observations — root + named child spans.
    const detail = await langfuseGet<{ observations: LangfuseObservation[] }>(
        `/api/public/traces/${foundTrace!.id}`,
    );
    const names = detail.observations.map((o) => o.name ?? '');
    // FHIR fetch span emitted by the auto-instrumented FHIR client.
    expect(
        names.some((n) => n.includes('fhir.Patient.read')),
        `expected a spa.fhir.Patient.read child span; got ${JSON.stringify(names)}`,
    ).toBe(true);
    // Auth-layer span emitted by buildGetToken().
    expect(
        names.some((n) => n.startsWith('spa.auth.token')),
        `expected a spa.auth.token.<mode> child span; got ${JSON.stringify(names)}`,
    ).toBe(true);
    // Card-level lifecycle span.
    expect(
        names.some((n) => n.includes('card.PatientHeader')),
        `expected a spa.card.PatientHeader child span; got ${JSON.stringify(names)}`,
    ).toBe(true);

    // The patientId attr must survive the wire on at least one span.
    const taggedWithPid = detail.observations.find(
        (o) => (o.metadata as Record<string, unknown> | undefined)?.['patientId'] === patientId,
    );
    expect(taggedWithPid, 'patientId attr must survive the SPA → agent → Langfuse round trip').toBeTruthy();

    // Rich FHIR-call attrs must reach Langfuse — these were silently
    // dropped pre-fix because the scrubber's SAFE_KEYS allowlist did
    // not include http_status / duration_ms / outcome / bundle_entries /
    // path / http_method. The bug only surfaced via direct Langfuse
    // peek; without this assertion every span looked correct in the
    // smoke but landed empty in production. Pin it.
    const fhirObs = detail.observations.find((o) => (o.name ?? '').includes('fhir.Patient.read'));
    expect(fhirObs, 'a spa.fhir.Patient.read observation must exist').toBeTruthy();
    const fhirMd = (fhirObs!.metadata as Record<string, unknown> | undefined) ?? {};
    for (const key of ['http_status', 'duration_ms', 'outcome', 'path', 'http_method'] as const) {
        expect(
            fhirMd[key],
            `spa.fhir.Patient.read metadata.${key} must reach Langfuse — got ${JSON.stringify(fhirMd)}`,
        ).toBeDefined();
    }
    expect(fhirMd['http_status']).toBe(200);
    expect(fhirMd['outcome']).toBe('ok');
    expect(fhirMd['http_method']).toBe('GET');

    // Auth span attrs.
    const authObs = detail.observations.find((o) => (o.name ?? '').includes('auth.token.oauth'));
    expect(authObs, 'a spa.auth.token.oauth observation must exist').toBeTruthy();
    const authMd = (authObs!.metadata as Record<string, unknown> | undefined) ?? {};
    expect(authMd['mode']).toBe('oauth');
    expect(authMd['outcome'], `auth span must record outcome (mint|refresh|...); got ${JSON.stringify(authMd)}`).toBeDefined();
});

test('Q12 Slice 3: /spa-trace rejects malformed bodies (400 invalid_span_tree)', async ({ page }) => {
    const cases: Array<unknown> = [
        {},
        { name: 'x', startMs: 'not-a-number', endMs: 1 },
        { name: 'x', startMs: 100, endMs: 50 },
    ];
    for (const body of cases) {
        const res = await page.request.post(SPA_TRACE_URL, { data: body });
        expect(res.status(), `malformed body must 400; body=${JSON.stringify(body)}`).toBe(400);
        const json = (await res.json()) as { error?: string };
        expect(json.error).toBe('invalid_span_tree');
    }
});

test('Q12 Slice 3: /spa-trace accepts a well-formed flat tree (202 ok)', async ({ page }) => {
    const res = await page.request.post(SPA_TRACE_URL, {
        data: {
            name: 'smoke-flat-root',
            startMs: 1, endMs: 2,
            attrs: { test_marker: 'q12-slice3-flat' },
        },
    });
    expect(res.status()).toBe(202);
    const json = (await res.json()) as { status?: string; node_count?: number };
    expect(json.status).toBe('ok');
    expect(json.node_count).toBe(1);
});
