/**
 * Cypress component tests — Briefing render
 *
 * 2 test cases:
 *  1. Layer-2 cache hit — briefing renders within ≤200ms TTFT
 *  2. Layer-2 miss — spinner is shown while waiting; content renders on arrival
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 */

/* global cy, describe, it, Cypress */

const PANEL_URL = 'http://localhost:5173/panel.html';
const API_URL   = 'http://localhost:3000';
const PID       = 'patient-elena';
const APPT_ID   = 'appt-morning-001';

function buildPanelUrl(pid = PID, apptId = APPT_ID) {
  return (
    `${PANEL_URL}?pid=${pid}`
    + `&iss=${encodeURIComponent('http://localhost:8300/apis/default/fhir')}`
    + `&launch=copilot-${pid}`
    + `&apptId=${encodeURIComponent(apptId)}`
  );
}

function visitWithToken(pid = PID, apptId = APPT_ID) {
  cy.visit(buildPanelUrl(pid, apptId), {
    onBeforeLoad(win) {
      win.sessionStorage.setItem(`copilot_${pid}_token`, 'test-bearer-token');
      win.sessionStorage.setItem(
        `copilot_${pid}_lastActiveDate`,
        new Date().toISOString().slice(0, 10)
      );
      win.__COPILOT_API_URL__ = API_URL;
    },
  });
}

const BRIEFING_BODY = {
  answer: 'Patient Elena has an established diagnosis of Type 2 diabetes mellitus with an A1C of 7.1%.',
  citations: [
    {
      resourceType: 'Condition',
      resourceId:   'cond-elena-t2dm',
      claim:        'Active diagnosis of Type 2 diabetes mellitus',
    },
    {
      resourceType: 'Observation',
      resourceId:   'obs-elena-a1c-2025-03',
      claim:        'Most recent A1C is 7.1%',
    },
  ],
  confidence: 'high',
};

// ─────────────────────────────────────────────────────────────────────────────

describe('Briefing render', () => {
  // ── 1. Layer-2 cache hit — TTFT ≤ 200ms ───────────────────────────────────
  it('renders the briefing within 200ms TTFT on a Layer-2 cache hit', () => {
    // The mock API responds immediately (simulating a cache hit).
    cy.intercept('GET', `${API_URL}/briefing/**`, {
      statusCode: 200,
      body: BRIEFING_BODY,
      // No artificial delay — cache hit is immediate.
    }).as('briefingCacheHit');

    visitWithToken();

    cy.wait('@briefingCacheHit');

    // Briefing section should be visible and contain the answer text.
    cy.get('#briefing-section').should('be.visible');
    cy.get('[data-testid="briefing-body"]').should('contain', 'Type 2 diabetes mellitus');

    // Citations should be rendered inside the briefing section.
    cy.get('#briefing-section .copilot-citation__link').should('have.length.at.least', 2);

    // TTFT must be ≤ 200ms (measured by panel.js and stored as a data attribute).
    cy.get('#briefing-section').then(($section) => {
      const ttft = parseInt($section.attr('data-ttft') ?? '9999', 10);
      expect(ttft).to.be.lte(200, `Briefing TTFT was ${ttft}ms — must be ≤ 200ms on cache hit`);
    });

    // window.__copilotBriefingTTFT__ is also set by panel.js for direct inspection.
    cy.window().then((win) => {
      expect(win.__copilotBriefingTTFT__).to.be.lte(
        200,
        `window.__copilotBriefingTTFT__ was ${win.__copilotBriefingTTFT__}ms`
      );
    });
  });

  // ── 2. Layer-2 miss — spinner shown, content renders on arrival ────────────
  it('shows spinner while briefing is loading and hides it once content arrives', () => {
    // Introduce a 400ms delay to simulate a cache miss / LLM generation.
    cy.intercept('GET', `${API_URL}/briefing/**`, (req) => {
      req.reply({
        statusCode: 200,
        body: BRIEFING_BODY,
        delay: 400,
      });
    }).as('briefingCacheMiss');

    visitWithToken();

    // Spinner should be visible immediately after the section appears.
    cy.get('#briefing-section').should('be.visible');
    cy.get('#briefing-spinner').should('be.visible');
    cy.get('[data-testid="briefing-body"]').should('be.empty');

    // After the delayed response, spinner hides and content renders.
    cy.wait('@briefingCacheMiss');

    cy.get('#briefing-spinner').should('not.be.visible');
    cy.get('[data-testid="briefing-body"]').should('contain', 'Type 2 diabetes mellitus');
  });
});
