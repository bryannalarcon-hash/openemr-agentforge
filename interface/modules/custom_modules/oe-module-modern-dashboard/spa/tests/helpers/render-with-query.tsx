/**
 * Test helper: render a card inside a fresh TanStack Query client +
 * mock the global `fetch` so the FHIR client serves the supplied
 * fixture bundle for the matching FHIR path.
 *
 * Each call gets its own `QueryClient` so per-test caches do not
 * bleed across assertions. `retry: false` is critical — RTL waits
 * up to 1 s for `queryByX` etc., and TanStack Query's default retry
 * behavior would silently restart failed queries past the wait.
 *
 * @package   ModernDashboard
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi, type Mock } from 'vitest';

interface UrlMatch {
    /** Substring matched against the full URL of each fetch call. */
    readonly contains: string;
    /** Body returned (JSON-serialized). */
    readonly json: unknown;
    /** HTTP status. Default 200. */
    readonly status?: number;
}

interface RenderOptions {
    /** Per-URL fixtures. The first match wins; later patterns fall
     *  through. Calls that match nothing get a `404` so the test
     *  fails loudly. */
    readonly fixtures: ReadonlyArray<UrlMatch>;
}

export function renderWithQuery(ui: ReactElement, opts: RenderOptions): RenderResult & { fetchSpy: Mock } {
    // The dev-token relay is the default getToken backend — give it a
    // canned token so card hooks don't bounce off the auth seam.
    const tokenFixture: UrlMatch = {
        contains: '/dev/fhir-token',
        json: {
            access_token: 'test-token',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
    };
    // Drain telemetry posts to /spa-trace so the unmount flush
    // doesn't leak as "unmatched fetch" warnings during card tests.
    const traceFixture: UrlMatch = {
        contains: '/spa-trace',
        json: { status: 'ok' },
        status: 202,
    };
    const fixtures: ReadonlyArray<UrlMatch> = [tokenFixture, traceFixture, ...opts.fixtures];

    const fetchSpy = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        for (const f of fixtures) {
            if (url.includes(f.contains)) {
                return new Response(JSON.stringify(f.json), {
                    status: f.status ?? 200,
                    headers: { 'content-type': 'application/json' },
                });
            }
        }
        // eslint-disable-next-line no-console
        console.error(`[test] unmatched fetch: ${url}`);
        return new Response('{"error":"unmatched"}', { status: 404 });
    });
    // Override the global fetch — the FHIR client and dev-token reader
    // both use globalThis.fetch by default.
    vi.stubGlobal('fetch', fetchSpy);

    const client = new QueryClient({
        defaultOptions: {
            queries: { retry: false, gcTime: 0, staleTime: 0 },
        },
    });
    const wrapped = (
        <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    );
    const result = render(wrapped);
    return { ...result, fetchSpy };
}
