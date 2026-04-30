/**
 * Cypress component tests — Chat UI
 *
 * 3 test cases:
 *  1. Streaming render — token events populate the assistant bubble in real-time
 *  2. Citation click — clicking a citation link triggers navigation to OpenEMR resource detail
 *  3. Error toast — network error during chat shows an error toast
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 */

/* global cy, describe, it, before, beforeEach, Cypress */

const PANEL_URL = 'http://localhost:5173/panel.html';
const API_URL   = 'http://localhost:3000';
const PID       = 'patient-elena';
const APPT_ID   = 'appt-001';

function visitWithToken(pid = PID) {
  cy.visit(
    `${PANEL_URL}?pid=${pid}&iss=http%3A%2F%2Flocalhost%3A8300%2Fapis%2Fdefault%2Ffhir&launch=copilot-${pid}`,
    {
      onBeforeLoad(win) {
        win.sessionStorage.setItem(`copilot_${pid}_token`, 'test-bearer-token');
        win.sessionStorage.setItem(`copilot_${pid}_lastActiveDate`, new Date().toISOString().slice(0, 10));
        win.__COPILOT_API_URL__ = API_URL;
      },
    }
  );
}

// ─────────────────────────────────────────────────────────────────────────────

describe('Chat UI', () => {
  // ── 1. Streaming render ────────────────────────────────────────────────────
  it('streams token events into the assistant bubble progressively', () => {
    // Simulate an SSE stream with multiple token events followed by a final event.
    const sseBody = [
      'data: {"type":"tool_call","name":"get_active_problems","input":{}}\n\n',
      'data: {"type":"tool_result","name":"get_active_problems","result":{"status":"ok"}}\n\n',
      'data: {"type":"token","text":"The patient has "}\n\n',
      'data: {"type":"token","text":"Type 2 diabetes."}\n\n',
      'data: {"type":"final","answer":{"answer":"The patient has Type 2 diabetes.","citations":[{"resourceType":"Condition","resourceId":"cond-t2dm","claim":"Type 2 diabetes mellitus"}],"confidence":"high"}}\n\n',
    ].join('');

    cy.intercept('POST', `${API_URL}/chat`, {
      statusCode: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: sseBody,
    }).as('chat');

    visitWithToken();

    cy.get('[data-testid="chat-input"]').type('What are the active problems?');
    cy.get('[data-testid="send-button"]').click();

    cy.wait('@chat');

    // User message should appear
    cy.get('.copilot-msg--user').should('contain', 'What are the active problems?');

    // Assistant bubble should contain the streamed text
    cy.get('[data-testid="assistant-bubble"]')
      .should('contain', 'Type 2 diabetes');

    // Tool-call indicator should have appeared
    cy.get('.copilot-tool-call').should('contain', 'get_active_problems');

    // Citation should be rendered
    cy.get('.copilot-citation__link').should('exist');
    cy.get('.copilot-citation__link').should('contain', 'Type 2 diabetes mellitus');
  });

  // ── 2. Citation click ──────────────────────────────────────────────────────
  it('records citation click data and links to OpenEMR resource detail', () => {
    const sseBody = [
      'data: {"type":"token","text":"See the diagnosis."}\n\n',
      'data: {"type":"final","answer":{"answer":"See the diagnosis.","citations":[{"resourceType":"Condition","resourceId":"cond-hypertension","claim":"Hypertension"}],"confidence":"high"}}\n\n',
    ].join('');

    cy.intercept('POST', `${API_URL}/chat`, {
      statusCode: 200,
      headers: { 'Content-Type': 'text/event-stream' },
      body: sseBody,
    }).as('chat');

    visitWithToken();

    cy.get('[data-testid="chat-input"]').type('What conditions does this patient have?');
    cy.get('[data-testid="send-button"]').click();
    cy.wait('@chat');

    cy.get('.copilot-citation__link').first().then(($link) => {
      // Verify the href contains OpenEMR resource route components
      const href = $link.attr('href');
      expect(href).to.include('Condition');
      expect(href).to.include('cond-hypertension');
    });

    // Simulate click (preventDefault since target=_parent would navigate away)
    cy.get('.copilot-citation__link').first().click({ force: true });

    // Check that click tracking was recorded
    cy.window().should((win) => {
      expect(win.__copilotLastCitationClick__).to.deep.include({
        resourceType: 'Condition',
        resourceId: 'cond-hypertension',
      });
    });
  });

  // ── 3. Error toast ────────────────────────────────────────────────────────
  it('shows an error toast on network failure during chat', () => {
    cy.intercept('POST', `${API_URL}/chat`, {
      forceNetworkError: true,
    }).as('chatError');

    visitWithToken();

    cy.get('[data-testid="chat-input"]').type('What medications is this patient on?');
    cy.get('[data-testid="send-button"]').click();

    cy.wait('@chatError');

    cy.get('[data-testid="error-toast"]').should('be.visible');
    cy.get('[data-testid="error-toast"]').should('contain', 'error');

    // Input should be re-enabled after the error
    cy.get('[data-testid="chat-input"]').should('not.be.disabled');
  });
});
