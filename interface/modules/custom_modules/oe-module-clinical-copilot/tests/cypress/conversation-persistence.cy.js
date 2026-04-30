/**
 * Cypress component tests — Conversation persistence
 *
 * 2 test cases:
 *  1. Within-visit history persists across panel close/reopen on same chart
 *  2. Across-day history is discarded (fresh conversation)
 *
 * @package   OpenEMR
 * @link      https://www.open-emr.org
 */

/* global cy, describe, it, Cypress */

const PANEL_URL = 'http://localhost:5173/panel.html';
const API_URL   = 'http://localhost:3000';
const PID       = 'patient-elena';

function buildPanelUrl(pid = PID, extra = '') {
  return `${PANEL_URL}?pid=${pid}&iss=http%3A%2F%2Flocalhost%3A8300%2Fapis%2Fdefault%2Ffhir&launch=copilot-${pid}${extra}`;
}

function seedSession(win, pid, overrides = {}) {
  win.sessionStorage.setItem(`copilot_${pid}_token`, overrides.token ?? 'test-bearer-token');
  win.sessionStorage.setItem(
    `copilot_${pid}_lastActiveDate`,
    overrides.lastActiveDate ?? new Date().toISOString().slice(0, 10)
  );
  if (overrides.history) {
    win.sessionStorage.setItem(`copilot_${pid}_history`, JSON.stringify(overrides.history));
  }
  if (overrides.conversationId) {
    win.sessionStorage.setItem(`copilot_${pid}_conversationId`, overrides.conversationId);
  }
  win.__COPILOT_API_URL__ = API_URL;
}

const CHAT_STREAM_BODY = [
  'data: {"type":"token","text":"Active problems: hypertension."}\n\n',
  'data: {"type":"final","answer":{"answer":"Active problems: hypertension.","citations":[],"confidence":"high"}}\n\n',
].join('');

// ─────────────────────────────────────────────────────────────────────────────

describe('Conversation persistence', () => {
  // ── 1. Within-visit history persists ──────────────────────────────────────
  it('replays prior messages when the panel is reopened on the same chart visit', () => {
    // Seed history that was accumulated in a previous open of the panel.
    const priorHistory = [
      { role: 'user',      content: 'What are the active problems?' },
      { role: 'assistant', content: 'Active problems: hypertension.' },
    ];

    cy.visit(buildPanelUrl(), {
      onBeforeLoad(win) {
        seedSession(win, PID, { history: priorHistory });
      },
    });

    // Both prior messages should be replayed into the conversation log.
    cy.get('.copilot-msg--user')
      .should('have.length.at.least', 1)
      .first()
      .should('contain', 'What are the active problems?');

    cy.get('[data-testid="assistant-bubble"]')
      .should('have.length.at.least', 1)
      .first()
      .should('contain', 'hypertension');
  });

  // ── 2. Across-day history is discarded ────────────────────────────────────
  it('starts a fresh conversation when the last active date is a previous calendar day', () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    const staleHistory = [
      { role: 'user',      content: 'Yesterday question' },
      { role: 'assistant', content: 'Yesterday answer' },
    ];

    cy.visit(buildPanelUrl(), {
      onBeforeLoad(win) {
        seedSession(win, PID, {
          lastActiveDate: yesterday,
          history: staleHistory,
        });
      },
    });

    // No prior messages should appear — history was expired.
    cy.get('.copilot-msg--user').should('not.exist');
    cy.get('[data-testid="assistant-bubble"]').should('not.exist');

    // The session key should have been updated to today.
    cy.window().then((win) => {
      const today  = new Date().toISOString().slice(0, 10);
      const stored = win.sessionStorage.getItem(`copilot_${PID}_lastActiveDate`);
      expect(stored).to.equal(today);
    });
  });
});
