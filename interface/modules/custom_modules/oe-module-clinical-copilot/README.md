# oe-module-clinical-copilot

AgentForge Clinical Co-Pilot — AI-powered chart-embedded panel for OpenEMR.

## Overview

This module installs a SMART-launched iframe panel into the patient-summary right rail. When a clinician opens a patient chart, the panel:

1. Performs a SMART `authorization_code` OAuth handshake scoped to that patient.
2. Fetches a pre-rendered briefing from the agent service (`GET /briefing/:patientId/:apptId`).
3. Streams AI responses via SSE (`POST /chat`).
4. Renders citations as click-targets that open OpenEMR's resource detail view.
5. Persists conversation history in `sessionStorage` for the visit; clears on patient switch.

## Installation

### Via OpenEMR Module Manager

1. Place (or clone) this directory under `interface/modules/custom_modules/oe-module-clinical-copilot/`.
2. Navigate to **Admin → Modules → Manage Modules**.
3. Find **AgentForge Clinical Co-Pilot** and click **Install**, then **Enable**.

The module is now active and will inject the Co-Pilot panel into every patient chart you open.

### Configuration

After enabling the module, set the agent service URL in **Admin → Globals** (or via environment variable):

| Global key | Default | Description |
|---|---|---|
| `clinical_copilot_api_url` | `http://localhost:3000` | Base URL of the agent service (S11 / MockOrchestratorAPI) |

## Local Development

### Prerequisites

- OpenEMR running locally (see `docker/development-easy/`).
- Node.js ≥ 20 for Cypress tests.
- The mock agent service (`agent/src/fixtures/mocks/mock-orchestrator-api.ts`) running on port 3000.

### Start the mock agent service

```bash
cd agent
node --experimental-strip-types --no-warnings src/fixtures/mocks/start-mock-api.ts
# or: npx tsx src/fixtures/mocks/start-mock-api.ts
```

### Run Cypress tests

From the module root:

```bash
npm install
npm run eval:ui          # headless Cypress against mock API
npm run cypress:open     # interactive Cypress (useful for debugging)
```

Tests that require a live OpenEMR Docker container are marked with
`cy.skip('Requires OpenEMR Docker — see README')` and are skipped automatically
in CI until the container is available.

### Run PHPUnit tests

```bash
# From OpenEMR root (requires Dockerized OpenEMR):
docker compose -f docker/development-easy/docker-compose.yml exec openemr \
    /root/devtools unit-test
```

Isolated PHP tests (no Docker needed):

```bash
# From OpenEMR root:
composer phpunit-isolated
```

### Code quality

```bash
# PHP
composer phpcs           # style check
composer phpcbf          # auto-fix style
composer phpstan         # static analysis (level 10)

# JavaScript
npm run lint             # ESLint + Prettier check
npm run lint:fix         # auto-fix
```

## Architecture

```
oe-module-clinical-copilot/
├── openemr.bootstrap.php       # Module entry point; registers Bootstrap class
├── Bootstrap.php               # Subscribes to SectionEvent for right-rail injection
├── composer.json               # Module metadata and autoload config
├── src/
│   └── SmartLauncher.php       # SMART authorization_code OAuth flow
├── public/
│   ├── panel.html              # Iframe target page
│   ├── panel.js                # Vanilla JS: SMART handshake + SSE chat + citations
│   └── panel.css               # Bootstrap-4-flavored styling
├── tests/
│   ├── unit/
│   │   └── SmartLauncherTest.php
│   └── cypress/
│       ├── launch-flow.cy.js
│       ├── chat-ui.cy.js
│       ├── conversation-persistence.cy.js
│       └── briefing-render.cy.js
├── cypress.config.js
└── package.json
```

## How the panel is injected

`Bootstrap.php` listens on `SectionEvent::EVENT_HANDLE`. When the event fires
for the `'secondary'` section (the right-rail of the patient summary), it adds
a `ClinicalCopilotCard` to that section. The card renders
`oe-module-clinical-copilot/public/panel.html` in an iframe with SMART launch
parameters (`iss`, `launch`, `patientId`) embedded in the `src` URL.

## SMART launch flow

1. `panel.js` loads inside the iframe. It reads `iss`, `launch`, and `patientId`
   from its own URL query string.
2. On first load (no token in `sessionStorage`) it calls `SmartLauncher.php`
   (PHP-side) to initiate the authorization-code grant. The PHP handler
   redirects to OpenEMR's OAuth2 `/authorize` endpoint.
3. After consent, OpenEMR redirects back with `?code=...`. `panel.js` exchanges
   the code for tokens via `SmartLauncher.php` and stores the access token in
   `sessionStorage` (keyed `copilot_token_{patientId}`).
4. On subsequent loads (same patient, same browser session) the token is reused.
   On patient switch, the old key is absent → new handshake runs.

## Eval gate

`npm run eval:ui` runs the full Cypress suite headlessly against the mock API.
The gate is green when all non-skipped tests pass. Docker-dependent tests are
skipped automatically in environments where OpenEMR is not running.
