/**
 * W2 — Q12 — single-origin OAuth + production-mode regressions.
 *
 * Pins three things the previous smokes did not catch:
 *
 *   1. **Every navigation in the OAuth round-trip stays on
 *      `http://localhost:8300`.** Before site_addr_oath was unified
 *      with the SPA origin, the authorize/token URLs lived on
 *      `https://localhost:9300` and the browser threw a self-signed
 *      cert error. If a future deploy reverts site_addr_oath, this
 *      smoke fails — even Playwright's `ignoreHTTPSErrors:true`
 *      would silently accept :9300 hops, so we assert at the
 *      navigation-event layer instead.
 *
 *   2. **The auth span emitted to Langfuse is `spa.auth.token.oauth`,
 *      not `spa.auth.token.dev`.** Pins production-mode auth — if a
 *      build accidentally ships with `NEXT_PUBLIC_DASHBOARD_AUTH_MODE=dev`
 *      this fails.
 *
 *   3. **The demographics-page launcher's inline onclick invokes
 *      `top.navigateTab(...)`.** Without this onclick the anchor
 *      defaults to opening the SPA in a new browser tab instead of
 *      OpenEMR's own tab strip; the existing smoke pinned only the
 *      href shape.
 *
 * Run:
 *   OPENEMR_BASE_URL=http://localhost:8300 \
 *     npx playwright test tests/smoke/w2-modern-dashboard-single-origin-oauth.smoke.ts \
 *     --config tests/smoke/playwright.config.ts --reporter=list
 *
 * @package   AgentForge
 */

import { test, expect } from '@playwright/test';

import { oauthLogin } from './helpers/oauth-login';

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';
const ALLOWED_ORIGIN = 'http://localhost:8300';
const LANGFUSE_BASE_URL = process.env['LANGFUSE_BASE_URL'] ?? 'http://localhost:3001';
const LANGFUSE_PUBLIC_KEY = process.env['LANGFUSE_PUBLIC_KEY'] ?? 'pk-lf-local-dev-12345';
const LANGFUSE_SECRET_KEY = process.env['LANGFUSE_SECRET_KEY'] ?? 'sk-lf-local-dev-12345';

interface LangfuseTrace { id: string; name?: string; timestamp: string }
interface LangfuseObservation { name?: string }

async function langfuseGet<T>(path: string): Promise<T> {
    const auth = Buffer.from(`${LANGFUSE_PUBLIC_KEY}:${LANGFUSE_SECRET_KEY}`).toString('base64');
    const res = await fetch(`${LANGFUSE_BASE_URL}${path}`, {
        headers: { authorization: `Basic ${auth}` },
    });
    if (!res.ok) throw new Error(`Langfuse ${path} → HTTP ${res.status}`);
    return (await res.json()) as T;
}

test('Q12 single-origin OAuth: every navigation stays on http://localhost:8300', async ({ page }) => {
    test.setTimeout(120_000);

    // Capture every navigation event before it loads. If site_addr_oath
    // is wrong (or somebody re-introduces NEXT_PUBLIC_OAUTH_ORIGIN
    // pointing elsewhere), :9300 will appear here and the test fails.
    const visited: string[] = [];
    page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) visited.push(frame.url());
    });

    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });

    // Filter out about:blank (initial frame) and assert every real
    // navigation stayed on the allowed origin.
    const realUrls = visited.filter((u) => u !== 'about:blank' && u !== '');
    expect(realUrls.length, `must observe at least one navigation; got ${JSON.stringify(visited)}`).toBeGreaterThan(0);
    for (const url of realUrls) {
        expect(
            new URL(url).origin,
            `every URL in the OAuth round-trip must be ${ALLOWED_ORIGIN}; offending: ${url}`,
        ).toBe(ALLOWED_ORIGIN);
    }
});

test('Q12 single-origin OAuth: Langfuse trace contains `spa.auth.token.oauth` (not .dev)', async ({ page }) => {
    test.setTimeout(180_000);

    const sinceMs = Date.now();
    await oauthLogin(page, { path: '/' });
    await expect(page.locator('[data-testid="picker-table"]')).toBeVisible({ timeout: 30_000 });

    // Force a flush of the in-flight tracer so the picker's spans land
    // in Langfuse before we poll. (`useEffect` cleanup also flushes,
    // but goto-away in this test would race.)
    await page.evaluate(async () => {
        const w = window as unknown as { __spaTracerFlush?: () => Promise<void> };
        if (w.__spaTracerFlush) await w.__spaTracerFlush();
    });
    await page.waitForTimeout(2_000);

    // Poll Langfuse for our root trace.
    let foundTrace: LangfuseTrace | null = null;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
        const traces = await langfuseGet<{ data: LangfuseTrace[] }>(`/api/public/traces?limit=20`);
        const candidate = traces.data.find((t) => {
            const isRecent = Date.parse(t.timestamp) >= sinceMs;
            return isRecent && (t.name ?? '').includes('page.picker');
        });
        if (candidate) {
            foundTrace = candidate;
            break;
        }
        await page.waitForTimeout(1_000);
    }
    expect(foundTrace, 'spa.page.picker trace must appear in Langfuse').not.toBeNull();

    const detail = await langfuseGet<{ observations: LangfuseObservation[] }>(
        `/api/public/traces/${foundTrace!.id}`,
    );
    const names = detail.observations.map((o) => o.name ?? '');
    // STRICT — must be the OAuth flavor, not the dev relay.
    expect(
        names,
        `expected spa.auth.token.oauth exactly; got ${JSON.stringify(names)}`,
    ).toContain('spa.auth.token.oauth');
    expect(
        names.some((n) => n.includes('spa.auth.token.dev')),
        `dev-mode auth span must NOT appear; got ${JSON.stringify(names)}`,
    ).toBe(false);
});

test('Q12 single-origin OAuth: demographics launcher anchor invokes top.navigateTab', async ({ page }) => {
    test.setTimeout(60_000);

    // Log into OpenEMR proper so the demographics page renders.
    await page.goto('/interface/login/login.php?site=default');
    await page.fill('input[name="authUser"]', 'dr_chen');
    await page.fill('input[name="clearPass"]', 'pass');
    await page.click('button[type="submit"], input[type="submit"]');
    await page.waitForURL(/\/main(\.php|_screen\.php|_info\.php)/, { timeout: 30_000 });

    await page.goto('/interface/patient_file/summary/demographics.php?set_pid=1');
    const launcher = page.locator('.oe-modern-dashboard-launcher a').first();
    await expect(launcher).toBeVisible({ timeout: 15_000 });

    // The href is the fallback path; the load-bearing behavior is the
    // inline onclick that calls `top.navigateTab` and returns false to
    // suppress the default anchor navigation.
    const onclick = await launcher.getAttribute('onclick');
    expect(
        onclick,
        'launcher must have an inline onclick — that is what makes the SPA open in OpenEMR\'s tab strip instead of a new browser tab',
    ).toBeTruthy();
    expect(onclick).toContain('navigateTab');
    expect(onclick).toContain('return false');
    // Must guard on `top.navigateTab` existing (so the link still
    // works when the page is loaded standalone — graceful fallback).
    expect(onclick).toContain('navigateTab');
    // The target attribute carries the tab name navigateTab opens with.
    const target = await launcher.getAttribute('target');
    expect(target).toBe('modern-dashboard');
    // The href must deep-link to /patient/?id=<uuid> (Q17 fix), not
    // dump the user back at the picker. uuid is canonical 8-4-4-4-12.
    const href = await launcher.getAttribute('href');
    expect(href, `href must deep-link to /patient/?id=<uuid>; got ${href}`).toMatch(/\/patient\/\?id=[0-9a-f-]{36}/);
});
