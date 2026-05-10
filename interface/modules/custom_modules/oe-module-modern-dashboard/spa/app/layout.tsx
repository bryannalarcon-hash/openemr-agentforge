import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
    title: 'Modern Patient Dashboard — OpenEMR',
    description:
        'Next-generation patient view for OpenEMR. Q12 — coexists with the '
        + 'classic PHP dashboard; built as a static-export SPA served from '
        + 'the oe-module-modern-dashboard public/ directory.',
};

export const viewport: Viewport = {
    width: 'device-width',
    initialScale: 1,
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
    return (
        <html lang="en">
            <body>{children}</body>
        </html>
    );
}
