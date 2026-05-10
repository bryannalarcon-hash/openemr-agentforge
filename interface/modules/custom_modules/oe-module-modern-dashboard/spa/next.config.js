/**
 * Next.js config for the Modern Dashboard SPA.
 *
 * Build output goes to `out/` then is moved to `../public/` (committed
 * to the repo) so OpenEMR Apache serves it directly. No Node runtime
 * is involved in production — the SPA is fully static.
 *
 *   output: 'export'      — generate /out/index.html + per-route HTML files
 *   basePath              — every URL emitted by Next is prefixed with the
 *                           module's web path so links + asset paths match
 *                           the OpenEMR-served location.
 *   trailingSlash: true   — index.html is served at the slashed path so a
 *                           clean `${basePath}/` URL works (otherwise the
 *                           browser hits a 404 on bare `/oe-module-...`).
 *   images.unoptimized    — required for static export (no Image Optimization
 *                           server in production).
 *
 * Q12 Slice 1: shell only. Slices 2-8 grow the routes / data fetching.
 */
const BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'export',
  basePath: BASE_PATH,
  assetPrefix: BASE_PATH,
  trailingSlash: true,
  images: { unoptimized: true },
  reactStrictMode: true,
};

module.exports = nextConfig;
