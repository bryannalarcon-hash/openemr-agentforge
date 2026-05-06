/**
 * Structural-only checks on the panel.js citation chip rendering.
 *
 * panel.js is a browser-only script (no module exports, depends on
 * window/document); we don't stand up jsdom for it. Instead we lock the
 * source-level invariants the supervisor relies on:
 *
 *   - renderCitationChips reads `verified` and `label` from each citation
 *     and applies `.w3-cite-chip--verified` / `.w3-cite-chip--unverified`
 *     classes accordingly.
 *   - Citations open the SHARED #w2-doc-modal (not the legacy
 *     #w3-cite-modal) — single modal experience.
 *   - The unverified chip carries a `title="Source could not be verified"`
 *     tooltip so hover reads as "do not rely on this".
 *
 * The full UX path (live /chat turn → chip render → click → embed loads)
 * is covered by the Playwright smoke at tests/smoke/w2-citation-chips.smoke.ts
 * (gated on a running OpenEMR + agent + Voyage stack).
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const PANEL_JS = readFileSync(
    join(
        process.cwd(),
        '..',
        'interface',
        'modules',
        'custom_modules',
        'oe-module-clinical-copilot',
        'public',
        'panel.js',
    ),
    'utf8',
);

const PANEL_CSS = readFileSync(
    join(
        process.cwd(),
        '..',
        'interface',
        'modules',
        'custom_modules',
        'oe-module-clinical-copilot',
        'public',
        'panel.css',
    ),
    'utf8',
);

test('panel.js: renderCitationChips branches on citation.verified === true', () => {
    assert.match(PANEL_JS, /verified === true/);
    assert.match(PANEL_JS, /w3-cite-chip--verified/);
});

test('panel.js: renderCitationChips treats label === "<unverified>" as unverified', () => {
    assert.match(PANEL_JS, /label === '<unverified>'/);
    assert.match(PANEL_JS, /w3-cite-chip--unverified/);
});

test('panel.js: unverified chip carries the "Source could not be verified" tooltip', () => {
    assert.match(PANEL_JS, /Source could not be verified/);
});

test('panel.js: citation chip click goes through openCitationInDocModal', () => {
    assert.match(PANEL_JS, /openCitationInDocModal/);
});

test('panel.js: openCitationInDocModal reuses the SHARED #w2-doc-modal (not w3-cite-modal)', () => {
    // The legacy w3-cite-modal injection function still exists for back-
    // compat but the chip click MUST go through the shared modal.
    const matches = PANEL_JS.match(/openCitationInDocModal\(/g) ?? [];
    assert.ok(matches.length >= 2, 'expected at least 2 references (definition + chip handler)');
    assert.match(PANEL_JS, /ensureW2DocModal\(/);
});

test('panel.js: openDocModal also reuses ensureW2DocModal (single modal element)', () => {
    // The doc-card path and the citation-chip path land on the same modal
    // element so the "view source" UX is consistent. If openDocModal
    // re-injects its own DOM, this regresses.
    assert.match(PANEL_JS, /function openDocModal\(.*?\)\s*\{[\s\S]*?ensureW2DocModal\(/);
});

test('panel.css: verified chip lean green; unverified chip lean amber', () => {
    assert.match(PANEL_CSS, /\.w3-cite-chip--verified\s*\{/);
    assert.match(PANEL_CSS, /\.w3-cite-chip--unverified\s*\{/);
    // Sanity-check distinct colors so the user-visible contrast is real.
    const verifiedRule = /\.w3-cite-chip--verified\s*\{[^}]*\}/.exec(PANEL_CSS);
    const unverifiedRule = /\.w3-cite-chip--unverified\s*\{[^}]*\}/.exec(PANEL_CSS);
    assert.ok(verifiedRule, 'verified rule missing');
    assert.ok(unverifiedRule, 'unverified rule missing');
    assert.notEqual(verifiedRule[0], unverifiedRule[0], 'verified and unverified styles must differ');
});

test('panel.css: modal verdict badges have distinct colors for each verdict', () => {
    assert.match(PANEL_CSS, /\.w2-cite-verdict--verified/);
    assert.match(PANEL_CSS, /\.w2-cite-verdict--unverified/);
});

test('panel.js: final-event handler guards against empty-after-render bubble', () => {
    // The previous logic (`accumulated = answer.answer ?? accumulated`)
    // overwrote streamed content with "" when the agent returned an
    // empty answer string. The fix computes visible text AFTER markdown
    // stripping and surfaces a fallback message when the bubble would
    // otherwise render blank. Lock in the structural shape.
    assert.match(
        PANEL_JS,
        /Empty-bubble fix/,
        'panel.js must carry the empty-bubble fix marker',
    );
    assert.match(
        PANEL_JS,
        /visibleText.length > 0/,
        'panel.js must check rendered visible text length, not raw answer',
    );
    assert.match(
        PANEL_JS,
        /I couldn'?t compose an answer/,
        'panel.js must surface a fallback when the bubble would be blank',
    );
});
