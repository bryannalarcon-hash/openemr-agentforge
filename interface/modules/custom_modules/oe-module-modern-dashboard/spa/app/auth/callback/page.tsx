/**
 * `/auth/callback/` — completes the OAuth2 PKCE flow.
 *
 * OpenEMR redirects the user here with `?code=...&state=...` after
 * consent. We exchange the code for tokens, store them, then navigate
 * to the originally-requested path (saved in sessionStorage by
 * `startLogin()`).
 *
 * Static-export-friendly: the route is statically known; all logic
 * runs client-side.
 *
 * @package   ModernDashboard
 */
'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

import { completeLogin } from '../../../lib/oauth';

function Inner() {
    const router = useRouter();
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        completeLogin()
            .then((returnTo) => {
                if (cancelled) return;
                router.replace(returnTo);
            })
            .catch((err: unknown) => {
                if (cancelled) return;
                setError(err instanceof Error ? err.message : 'Unknown OAuth error');
            });
        return () => {
            cancelled = true;
        };
    }, [router]);

    if (error !== null) {
        return (
            <main
                role="alert"
                style={{
                    minHeight: '100vh',
                    padding: 32,
                    fontFamily: 'system-ui, sans-serif',
                    color: '#842029',
                }}
            >
                <h1>Sign-in failed</h1>
                <p>{error}</p>
                <p>
                    <a href="../" style={{ color: '#1a6dbf' }}>
                        Back to the dashboard
                    </a>
                </p>
            </main>
        );
    }

    return (
        <main
            style={{
                minHeight: '100vh',
                padding: 32,
                fontFamily: 'system-ui, sans-serif',
                color: '#6c757d',
            }}
        >
            <p>Signing in…</p>
        </main>
    );
}

export default function CallbackPage() {
    return (
        <Suspense fallback={null}>
            <Inner />
        </Suspense>
    );
}
