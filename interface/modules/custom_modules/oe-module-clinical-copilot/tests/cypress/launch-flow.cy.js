/**
 * Cypress component tests — SMART launch flow
 *
 * 4 test cases:
 *  1. Successful SMART launch → panel is ready with input enabled
 *  2. ACL deny → error toast shown, input stays disabled
 *  3. Token expired mid-conversation → re-launch prompt shown
 *  4. Patient switch → fresh conversation (no prior history)
 *
 * Launch path (post UI redesign):
 *  Top-menu "Clinical Co-Pilot" → navigateTab() → bottom tab loads panel.html
 *  directly as a full-frame page (not an iframe in the right rail).
 *  Tests that require a live OpenEMR Docker container are marked with
 *  cy.skip('Requires OpenEMR Docker').
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 */

/* global cy, describe, it, before, beforeEach, Cypress */

// ─── Helpers ──────────────────────────────────────────────────────────────────

// After the UI redesign panel.html is loaded as a standalone full-frame page
// inside the OpenEMR tab system (not inside a right-rail iframe).
// In CI / component tests we visit panel.html directly via the dev server.
const PANEL_URL = 'http://localhost:5173/panel.html';
const API_URL   = 'http://localhost:3000';

/**
 * Visit panel.html with a pre-seeded token in sessionStorage so we skip the
 * SMART handshake (testing the happy path after auth).
 *
 * @param {object} opts
 * @param {string} opts.pid
 * @param {string} [opts.apptId]
 * @param {string} [opts.token]
 */
function visitWithToken({ pid, apptId = '', token = 'test-bearer-token' }) {
  cy.visit(
    `${PANEL_URL}?pid=${pid}&iss=http%3A%2F%2Flocalhost%3A8300%2Fapis%2Fdefault%2Ffhir&launch=copilot-${pid}${apptId ? `&apptId=${apptId}` : ''}`,
    {
      onBeforeLoad(win) {
        win.sessionStorage.setItem(`copilot_${pid}_token`, token);
        win.sessionStorage.setItem(`copilot_${pid}_lastActiveDate`, new Date().toISOString().slice(0, 10));
        // Inject API URL
        win.__COPILOT_API_URL__ = API_URL;
      },
    }
  );
}

// ─────────────────────────────────────────────────────────────────────────────

describe('Launch flow (top-menu → bottom tab)', () => {
  // ── 1. Successful launch ───────────────────────────────────────────────────
  it('shows ready state and enabled input after successful SMART launch', () => {
    const pid = 'patient-elena';

    // Stub the briefing endpoint (no appointment context in this test)
    cy.intercept('GET', `${API_URL}/briefing/**`, {
      statusCode: 200,
      body: {
        answer: 'Patient briefing.',
        citations: [],
        confidence: 'high',
      },
    }).as('briefing');

    visitWithToken({ pid });

    // panel.html loads as a full-frame page in the tab (same DOM structure as before)
    cy.get('[data-testid="copilot-panel"]').should('be.visible');
    cy.get('#status-text').should('contain', 'Ready');
    cy.get('[data-testid="chat-input"]').should('not.be.disabled');
    cy.get('[data-testid="send-button"]').should('not.be.disabled');
  });

  // ── 2. ACL deny ───────────────────────────────────────────────────────────
  it('shows error toast and keeps input disabled on ACL deny (403)', () => {
    // tab.php enforces ACL server-side; panel.js also handles 403 from smart-launch.php.
    // This test exercises the panel.js path (requires live OpenEMR session).
    cy.skip('Requires OpenEMR Docker — tab.php + smart-launch.php ACL check needs live session');

    // Stub the callback to simulate a 403.
    cy.intercept('GET', '**/smart-launch.php**', {
      statusCode: 403,
      body: { error: 'ACL check failed.' },
    }).as('smartCallback');

    const pid = 'patient-restricted';
    cy.visit(`${PANEL_URL}?pid=${pid}&iss=http%3A%2F%2Flocalhost%3A8300%2Fapis%2Fdefault%2Ffhir&launch=copilot-${pid}&code=auth-code&state=state-nonce`);

    cy.wait('@smartCallback');
    cy.get('[data-testid="error-toast"]').should('be.visible');
    cy.get('[data-testid="error-toast"]').should('contain', 'Access denied');
    cy.get('[data-testid="chat-input"]').should('be.disabled');
  });

  // ── 3. Token expired mid-conversation ─────────────────────────────────────
  it('shows error toast and prompts re-launch when 401 received mid-conversation', () => {
    const pid = 'patient-expired';

    cy.intercept('POST', `${API_URL}/chat`, {
      statusCode: 401,
      body: { error: 'Unauthorized' },
    }).as('chatExpired');

    visitWithToken({ pid, token: 'expired-token' });

    // Type a message and send it
    cy.get('[data-testid="chat-input"]').type('What are the active problems?');
    cy.get('[data-testid="send-button"]').click();

    cy.wait('@chatExpired');
    cy.get('[data-testid="error-toast"]').should('be.visible');
    cy.get('[data-testid="error-toast"]').should('contain', 'expired');
  });

  // ── 4. Patient switch → fresh conversation ────────────────────────────────
  it('starts a fresh conversation when switching to a different patient', () => {
    const pidA = 'patient-alice';
    const pidB = 'patient-bob';

    cy.intercept('GET', `${API_URL}/briefing/**`, { statusCode: 200, body: { answer: '', citations: [] } });
    cy.intercept('POST', `${API_URL}/chat`, {
      statusCode: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: 'data: {"type":"token","text":"Hello!"}\n\ndata: {"type":"final","answer":{"answer":"Hello!","citations":[],"confidence":"high"}}\n\n',
    }).as('chat');

    // First: visit as patient A, send a message
    visitWithToken({ pid: pidA });
    cy.get('[data-testid="chat-input"]').type('Tell me about patient A.');
    cy.get('[data-testid="send-button"]').click();
    cy.wait('@chat');
    cy.get('.copilot-msg--assistant').should('exist');

    // Now: visit as patient B — no history should appear
    visitWithToken({ pid: pidB });

    cy.get('.copilot-msg--user').should('not.exist');
    cy.get('.copilot-msg--assistant').should('not.exist');
    cy.get('[data-testid="chat-input"]').should('not.be.disabled');
  });

  // ── 5. Menu-driven tab open (integration, requires Docker) ─────────────────
  it('opens Co-Pilot as bottom tab when "Clinical Co-Pilot" menu item is clicked', () => {
    cy.skip('Requires OpenEMR Docker — tests navigateTab() wiring via live top-menu');

    // Log in to OpenEMR
    cy.visit('http://localhost:8300/');
    cy.get('#authUser').type('admin');
    cy.get('#clearPass').type('pass');
    cy.get('[type=submit]').click();

    // The top menu should contain "Clinical Co-Pilot" under Miscellaneous
    cy.get('nav').contains('Miscellaneous').click();
    cy.contains('Clinical Co-Pilot').click();

    // The bottom tab bar should show a "ccp" tab with the correct label
    // (tab title is set by the page's <title> after load)
    cy.get('[data-testid="copilot-panel"]', { timeout: 10000 }).should('be.visible');
  });
});
