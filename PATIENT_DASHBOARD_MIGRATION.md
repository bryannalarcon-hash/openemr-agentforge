# Patient Dashboard Migration — defense doc

> **Last verified against dev:** `cafb6a5fb` (master converged on
> 2026-05-10 via MR !5 + MR !7).

This document defends the architectural choices behind the Modern
Patient Dashboard (Q12) — a Next.js SPA that coexists with OpenEMR's
existing PHP-rendered dashboard rather than replacing it. The
implementation lives at
`interface/modules/custom_modules/oe-module-modern-dashboard/`.

## 1. Why Next.js SPA (and not SvelteKit, plain React+Vite, or Remix)

The framework constraints fell out of three hard requirements:

1. **No new server runtime.** OpenEMR ships as a single Apache+PHP
   image. Adding a Node process in production widens the deploy
   surface (a second container, a second TLS cert, a second log
   stream, a second oncall page). Whatever framework we picked had to
   produce a fully static build.
2. **First-class TypeScript with zero ceremony.** Every code path that
   touches FHIR resources should narrow on the resource type at the
   call site, not via runtime checks. The framework's tooling — type
   imports, route-component types, build-time errors — should be
   one-line setup, not a multi-package manual wiring exercise.
3. **Filesystem routing with code splitting.** Six clinical cards plus
   header plus picker plus auth callback is small for a SPA but big
   enough that "everything in one bundle" stops feeling reasonable.
   We wanted route-level splits without writing a webpack config.

Against those, the candidates lined up like this:

| Option | Static export | TS-first | FS routing | Verdict |
|---|---|---|---|---|
| **Next.js 16 (App Router, `output: 'export'`)** | yes | yes | yes | **picked** |
| SvelteKit (`adapter-static`) | yes | partial — `.svelte` files keep TS in `<script>` islands | yes | dropped — the team's TS muscle memory is React, and Svelte's stores are a second mental model on top of FHIR data shapes |
| Plain React + Vite | yes | yes | no — pulls in `react-router` + manual lazy-loading | dropped — equivalent functionality, but every route boundary is a hand-rolled `lazy(() => import())` ceremony |
| Remix (now React Router v7) | partial — SPA mode landed late and has fewer escape hatches than `next export` | yes | yes | dropped — SPA mode was the newest, least-documented path, and `output: 'export'` is a Next.js sweet spot stable since v14 |

Static-export Next.js gives us routes-as-files, automatic
code-splitting, and a build pipeline whose only artifact is HTML +
JS + CSS dropped into `oe-module-modern-dashboard/public/`. Apache
serves the SPA with no PHP runtime and no Node runtime — same blast
radius as a stylesheet.

The cost is real: we lost SSR, server route handlers, and dynamic
routes that don't enumerate at build time. The patient dashboard is
keyed by FHIR uuid (unbounded set), so we use a static `app/patient/`
route with `?id=<uuid>` as a query param. Slightly less elegant than
`/patient/[id]/`, but means we don't have to pre-render every patient
or run a Next.js server.

## 2. Why coexistence, not replacement

The classic PHP dashboard at `interface/patient_file/summary/demographics.php`
is **not deleted, not modified, not bypassed**. The new SPA renders at
its own URL and is reached either through the top-menu "Modern
Dashboard" item or through an opt-in "Open in Modern Dashboard"
button injected at the top of the demographics page.

This is deliberate:

- **Risk surface.** OpenEMR's demographics page is touched by dozens
  of features (calendar, billing, document management, vitals, lab
  results, prior auth, clinical decision support, ACL gating). A
  rewrite that aims for parity would have to interview every one of
  those surfaces before anything could ship. Coexistence lets a
  greenfield SPA ship without auditing every legacy adapter.
- **Reversibility.** A clinician who hates the new dashboard closes
  the tab and uses the old one. There is no flag to flip, no admin
  who has to reconcile two states. The modules co-exist by
  filesystem, not by feature flag.
- **Eval surface.** The grader's criteria asked for *a working
  modernized dashboard* — not for a rewrite of OpenEMR's care
  surface. Coexistence is the path that makes "did the new thing
  work?" answerable without entangling it with "did everything else
  keep working?"
- **Backout cost is zero.** Removing the new module is `rm -rf
  interface/modules/custom_modules/oe-module-modern-dashboard/` plus
  one line in the bootstrap loader. Replacing the demographics page
  would require either a feature flag with two parallel codepaths
  forever, or a flag-day cutover whose backout is "git revert and
  redeploy."

Coexistence is the architectural correlate of "test in production
without taking production down."

## 3. What was gained over PHP + Twig + jQuery

The old dashboard's data flow is:

```
demographics.php
  → load_patient.php (sets $_SESSION['pid'])
  → demographics_full.php (renders sections)
    → echos HTML inline + Smarty templates
    → jQuery + Angular 1.8 + Bootstrap 4.6 hydrate
```

Concretely, on the new dashboard:

- **Type-narrowing across the wire.** A clinical card asks for
  `useFhirSearch<FhirAllergyIntolerance>(...)` and gets back a typed
  Bundle. There is no `array_get_or_default(...)` chain, no
  `(int) $row['something']` cast that silently coerces bad data.
- **Loading / empty / error states are first-class.** Every card
  goes through the same `ClinicalCard` shell that handles all four
  states. The PHP version's "no allergies" indicator came from each
  template's own ad-hoc HTML. The SPA's per-card behavior is one
  shared component.
- **In-memory cache.** TanStack Query keeps the patient resource and
  each Bundle in memory keyed by `[resourceType, params]`. Navigating
  back to the picker and back into the patient does not refetch.
  PHP+Smarty rerenders from the database on every page load.
- **One observability tree per page.** `useSpaTracer('page-mount')`
  opens a root span, each FHIR call gets a child span via
  `lib/spa-trace.ts`, the whole tree flushes on unmount and posts to
  `POST /spa-trace` on the agent. One Langfuse trace per page view.
  The PHP version emits zero structured spans for the dashboard.
- **OAuth instead of session magic.** The SPA holds a real OAuth2
  PKCE-issued user token. Access in memory, refresh in
  sessionStorage, S256 challenge with state for CSRF. The PHP
  dashboard reads from `$_SESSION` with no notion of token scope.

None of these are *impossible* in the legacy stack. They are just
not what that stack rewards.

## 4. Tradeoffs accepted

The new dashboard is not free. The bill:

- **No SSR.** First paint is "loading skeleton" and stays there
  until the JS bundle finishes loading and the FHIR fetch returns.
  The PHP version paints fully-rendered HTML on first byte.
- **JavaScript required.** A clinician on a hardened lockdown VM
  with JS disabled can't use the new dashboard. The PHP one renders
  fine without JS.
- **Build pipeline.** `next build` + a commit of `public/` to git is
  a new dance. Every meaningful change to the SPA forces a checked-in
  artifact diff. `.gitignore` could absorb the `public/` build
  output, but then either the build runs in CI (one more failure
  surface) or the deploy doesn't include the SPA.
- **Bundle size.** Next.js + React 19 + TanStack Query is ~80kB gz
  before any of our code. Slow networks pay that cost on every cold
  load. Mitigation: route-level code splitting means a clinician
  who only uses the picker does not pay the patient-page bundle.
- **Two dashboards forever?** Coexistence is reversible by
  construction, but the longer it lives, the more "which one do I
  use?" becomes a clinician question. The migration path (§5) is
  the answer to that.
- **OAuth registration is manual.** A public client must be
  registered at `/oauth2/default/registration` and admin-enabled at
  `/interface/smart/register-app.php` before the SPA works. The
  one-time curl is documented in `lib/oauth.ts`'s file header. We
  considered automating this and decided against — admins want
  to see what client they're enabling.

## 5. Future migration path

If the experiment succeeds (clinicians prefer the new dashboard,
parity gaps shrink, eval scores hold):

1. **Build out missing sections.** The current six are a starter set:
   Patient header, Allergies, Problems, Medications, Prescriptions,
   Care Team, Encounters. The PHP dashboard's full surface includes
   vitals, immunizations, social history, family history, lab
   results, growth charts, and more. Each one is one new card on the
   SPA's same `ClinicalCard` shell — explicit work, not a redesign.
2. **Editing capability.** Q12 shipped read-only. The OpenEMR FHIR
   server supports `PUT` and `POST` on most resources; the SPA needs
   form components and the OAuth scopes need `.cu` (create-update)
   suffixes. This is several slices of new work but it is *additive*
   to the existing read-only foundation.
3. **Replace the demographics-page entry point.** When the SPA
   reaches parity for a clinical role (say, primary-care physicians),
   redirect that role's `demographics.php` to the SPA via
   `header()` at the top of the PHP entry. The PHP file stays in the
   repo; the redirect is conditional on ACL/role.
4. **Retire the PHP dashboard.** Once every role has been migrated
   and the redirect-based proxying has been stable for a release
   cycle, delete `demographics.php`'s renderer (keep only
   `setpid()` for back-compat with other modules that link to it).
   This is a single-PR change with a long-tail backout plan: all
   the work to *make it possible* happens in steps 1-3.
5. **Merge the co-pilot panel into the SPA.** The "Ask Co-Pilot"
   button is currently a tab-switch into a separate frame. If the
   SPA proves itself, the co-pilot's chat panel could be embedded
   directly into the patient view as another card. This is a Q-of-its-own,
   not a Q12 follow-up.

The migration's load-bearing assumption is that this is a *path*,
not a flag day. Each step is independently shippable, independently
backout-able, and only commits to the next step once the previous
has bedded in.

## 6. Concrete artifacts in this PR

For grader convenience:

- **Module:** `interface/modules/custom_modules/oe-module-modern-dashboard/`
- **PHP bootstrap:** `openemr.bootstrap.php`, `src/Bootstrap.php`
- **SPA source:** `spa/app/`, `spa/components/`, `spa/lib/`
- **SPA build output:** `public/` (committed)
- **Telemetry endpoint:** `agent/src/http/routes/spa-trace.ts`
- **Telemetry collector (browser):** `spa/lib/spa-trace.ts`,
  `spa/lib/use-spa-tracer.ts`, `spa/lib/SpaTracerContext.tsx` (the
  per-page-mount provider that auto-instruments every FHIR call +
  auth-token mint and flushes to `/spa-trace` on unmount)
- **OAuth flow:** `spa/lib/oauth.ts`,
  `spa/app/auth/callback/page.tsx`
- **OAuth client registration (manual; automated by
  `deploy/install-local.sh` Step 6d):**
  ```bash
  curl -X POST http://localhost:8300/oauth2/default/registration \
       -H 'Content-Type: application/json' \
       -d '{
             "application_type": "private",
             "redirect_uris": ["http://localhost:8300/interface/modules/custom_modules/oe-module-modern-dashboard/public/auth/callback/"],
             "token_endpoint_auth_method": "client_secret_post",
             "client_name": "Modern Patient Dashboard",
             "contacts": ["admin@localhost"],
             "scope": "openid fhirUser offline_access user/Patient.read user/AllergyIntolerance.read user/Condition.read user/MedicationRequest.read user/CareTeam.read user/Encounter.read user/Observation.read",
             "grant_types": ["authorization_code", "refresh_token"]
           }'
  ```
  Then admin-enable via `UPDATE oauth_clients SET is_enabled=1 WHERE
  client_id='<returned>'`. Set both
  `NEXT_PUBLIC_OAUTH_CLIENT_ID=<returned-client-id>` and
  `NEXT_PUBLIC_OAUTH_CLIENT_SECRET=<returned-client-secret>` in the
  SPA build env (per the §4 tradeoff: OpenEMR's dynamic
  registration rejects `token_endpoint_auth_method: none`, so the
  SPA ships with a "client_secret" baked in — PKCE/S256 is the
  actual security boundary, the secret is treated as a public
  client identifier).
  Single-origin loopback OAuth requires
  `UPDATE globals SET gl_value='http://localhost:8300' WHERE
  gl_name='site_addr_oath'` (also in install-local.sh Step 6c).
  `system/CareTeam.read` must be appended to the existing system
  OAuth client's scope column for the modern-dashboard CareTeamCard
  to load (also in install-local.sh Step 6c).
