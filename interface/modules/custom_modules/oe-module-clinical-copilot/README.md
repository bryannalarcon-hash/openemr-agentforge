# oe-module-clinical-copilot

AgentForge Clinical Co-Pilot — AI-powered chat assistant for OpenEMR, accessible via the top navigation menu and the bottom tab bar.

## Overview

This module adds a **Clinical Co-Pilot** entry to OpenEMR's top **Miscellaneous** menu.  Clicking the entry opens the chat UI as a dedicated bottom tab — the same tab system used by Calendar, Messages, and Patient Flow Board.

The chat UI:

1. Performs a SMART `authorization_code` OAuth handshake scoped to the current patient (when a patient is selected).
2. Fetches a pre-rendered briefing from the agent service (`GET /briefing/:patientId/:apptId`).
3. Streams AI responses via SSE (`POST /chat`).
4. Renders citations as click-targets that open OpenEMR's resource detail view.
5. Persists conversation history in `sessionStorage` for the visit; clears on patient switch.

## Installation

### Via OpenEMR Module Manager

1. Place (or clone) this directory under `interface/modules/custom_modules/oe-module-clinical-copilot/`.
2. Navigate to **Admin → Modules → Manage Modules**.
3. Find **AgentForge Clinical Co-Pilot** and click **Install**, then **Enable**.

After enabling, the **Miscellaneous** top menu will contain a **Clinical Co-Pilot** item.

### Where to find the menu item

After enabling the module: in the OpenEMR top navigation bar, click **Miscellaneous** → **Clinical Co-Pilot**.

This opens (or focuses) the chat tab at the bottom of the screen, labelled **Clinical Co-Pilot**.

### Configuration

After enabling the module, set the agent service URL in **Admin → Globals** (or via environment variable):

| Global key | Default | Description |
|---|---|---|
| `clinical_copilot_api_url` | `http://localhost:3000` | Base URL of the agent service (S11 / MockOrchestratorAPI) |

## Auto-open at Login

The chat tab can be configured to open automatically every time a clinician logs in, alongside Calendar and Messages.

OpenEMR controls which tabs open at login via the **`default_open_tabs`** list in the database (Admin → Lists → Default Open Tabs, or via direct SQL).

### One-liner admin SQL (run once per database)

```sql
-- Enable the Clinical Co-Pilot tab so it auto-opens at every login.
-- Replace seq=90 with any free sequence number (Calendar=10, Messages=50).
INSERT INTO list_options
    (list_id, option_id, title, notes, seq, activity)
VALUES
    ('default_open_tabs', 'ccp', 'Clinical Co-Pilot',
     'interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
     90, 1)
ON DUPLICATE KEY UPDATE
    notes='interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default',
    activity = 1;
```

The `?site=default` is required: OpenEMR's `globals.php` returns
HTTP 400 *"Site ID is missing from session data!"* when a request
arrives without either a session-bound `site_id` or a `?site=` query
param. Without it the auto-open tab can disappear or refresh into a
400 page after a session rotation.

To disable auto-open without removing the row:

```sql
UPDATE list_options SET activity = 0
WHERE list_id = 'default_open_tabs' AND option_id = 'ccp';
```

### Via the Admin UI

1. Go to **Admin → Lists** (or **Admin → Config → Lists**).
2. Select **Default Open Tabs** from the list dropdown.
3. Add a new row:
   - **Option ID:** `ccp`
   - **Title:** `Clinical Co-Pilot`
   - **URL (Notes):** `interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php?site=default`
   - **Seq:** `90`
   - **Active:** checked

## Manual test plan (browser walkthrough)

1. **Install** the module via Module Manager (Admin → Modules → Manage Modules → Enable).
2. **Log out and log back in** as `admin` / `pass`.
3. **Menu entry:** Open the top **Miscellaneous** menu — confirm "Clinical Co-Pilot" is listed. Click it.
4. **Bottom tab opens:** A new tab labelled "Clinical Co-Pilot" (or "Loading Clinical Co-Pilot...") appears at the bottom. After load it shows the chat UI with the teal header and a disabled input.
5. **Tab is reused:** Click Miscellaneous → Clinical Co-Pilot again — the existing tab is focused, no duplicate opens.
6. **Auto-open:** Run the one-liner SQL above, log out, log back in — the Co-Pilot tab opens automatically alongside the Calendar tab.
7. **Right rail absent:** Open any patient chart. Confirm there is no Co-Pilot panel card in the right-side rail (the old design is removed).
8. **ACL:** Log in as a user without `patients/demo` access — "Clinical Co-Pilot" should not appear in the Miscellaneous menu.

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
├── Bootstrap.php               # Listens on MenuEvent::MENU_UPDATE to inject menu item
├── composer.json               # Module metadata and autoload config
├── src/
│   └── SmartLauncher.php       # SMART authorization_code OAuth flow
├── public/
│   ├── tab.php                 # ACL-gated entry point; redirects to panel.html
│   ├── panel.html              # Full-frame chat UI (used by the bottom tab)
│   ├── panel.js                # Vanilla JS: SMART handshake + SSE chat + citations
│   └── panel.css               # Bootstrap-4-flavored styling (100vh flex column)
├── tests/
│   ├── unit/
│   │   └── SmartLauncherTest.php
│   └── cypress/
│       ├── launch-flow.cy.js          # Menu → tab launch path
│       ├── chat-ui.cy.js
│       ├── conversation-persistence.cy.js
│       └── briefing-render.cy.js
├── cypress.config.js
└── package.json
```

## How the tab is opened

`Bootstrap.php` listens on `MenuEvent::MENU_UPDATE`.  When the event fires it appends a
`Clinical Co-Pilot` entry to the **Miscellaneous** menu group.  The menu item URL points
to `public/tab.php`.

When the user clicks the menu item, `tabs_view_model.js`'s `menuActionClick()` handler
calls `navigateTab(url, 'ccp', ...)`.  `navigateTab()` either creates a new tab or
navigates the existing `ccp` iframe to the URL — matching the behaviour of Calendar,
Messages, and every other built-in tab.

`public/tab.php` performs a server-side ACL check (`patients/demo`) and then HTTP-redirects
to `panel.html` with SMART launch query parameters (`pid`, `iss`, `launch`) populated from the
current OpenEMR session.

## SMART launch flow

1. `panel.js` loads inside the tab iframe. It reads `iss`, `launch`, and `pid`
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
