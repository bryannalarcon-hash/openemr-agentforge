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

const REVIEW_JS = readFileSync(
    join(
        process.cwd(),
        '..',
        'interface',
        'modules',
        'custom_modules',
        'oe-module-clinical-copilot',
        'public',
        'review',
        'review.js',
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

test('panel.js: document chip prefers source_doc_name over internal locators', () => {
    // Group B (N1): for source_type='document' citations the chip label
    // should show the uploaded filename. The branch must reference
    // source_doc_name *before* falling back to page_or_section /
    // field_or_chunk_id / resourceId.
    assert.match(PANEL_JS, /source_doc_name/);
    // The filename branch should appear inside the chip-label decision
    // block (i.e. before the fallback chain).
    const chipLabelBlock = PANEL_JS.match(/if \(st === 'document'\) \{[\s\S]*?\}\s*else if \(st === 'guideline'\)/);
    assert.ok(chipLabelBlock, 'document chip-label branch must exist');
    assert.match(chipLabelBlock[0], /c\.source_doc_name/, 'document branch must read source_doc_name first');
});

test('panel.js: document chip truncates filename to 24 graphemes with ellipsis', () => {
    // Multi-byte safety: must use Array.from to count graphemes, not
    // String.length (which counts UTF-16 code units and undercounts
    // emoji / accented chars). The 24-char limit + ellipsis pattern is
    // the locked decision D4.
    assert.match(PANEL_JS, /Array\.from\(filename\)/, 'must use Array.from for grapheme-safe truncation');
    assert.match(PANEL_JS, /\.slice\(0, ?24\)/, 'must truncate at 24 graphemes');
    assert.match(PANEL_JS, /'…'|"…"/, 'must append an ellipsis on truncation');
});

test('panel.js: document chip exposes full filename via title= for hover', () => {
    // The hover tooltip must carry the full filename so the user can
    // verify the truncated chip's source. Plan §2 Decision D4.
    // The unverified-tooltip path ("Source could not be verified") must
    // also stay intact — the merge case combines both signals.
    assert.match(PANEL_JS, /chip\.title = titleAttr/);
    assert.match(PANEL_JS, /Source could not be verified/, 'unverified tooltip must remain');
});

test('panel.js: chat-send body forwards `name` on attached docs', () => {
    // Plan §6 Group B Δ6: panel.js must include the uploaded filename
    // in each attachedDocs[] entry so chat.ts → citation_finder can
    // populate source_doc_name on document citations.
    assert.match(PANEL_JS, /attachedDocs[\s\S]{0,400}name:/);
});

test('review.js: header prefers boot.document_name over doc_type', () => {
    // Group C follow-up: the modal header used to read "Review: lab_pdf"
    // (internal doc-type identifier). Now it should read the uploaded
    // filename, e.g. "Review: p01-chen-lipid-panel.pdf". Falls back to
    // doc_type when document_name is absent (legacy boot payloads).
    assert.match(REVIEW_JS, /boot\.document_name \|\| boot\.doc_type/);
    // The full filename also goes into title= for hover tooltip.
    assert.match(REVIEW_JS, /heading\.title = boot\.document_name/);
});

test('panel.js: w2-review-outcome handler removes processed doc from queue', () => {
    // Regression: clicking accept_db on doc 1 of N used to close the
    // entire modal. The handler must splice the current entry out and
    // re-open the modal at the same index (now pointing at what used
    // to be the next doc). Closing only happens when the queue empties.
    assert.match(PANEL_JS, /uploadQueue\.splice\(queueIndex, 1\)/,
        'process-and-remove: must splice the current entry out of the queue');
    // The fallback path (queue is already empty) still closes.
    assert.match(PANEL_JS, /if \(uploadQueue\.length === 0\) \{[\s\S]*?w2\.closeModal\(\);/,
        'after splice: when queue is empty, closeModal');
});

test('panel.js: extraction_failed warning surfaces a per-file toast', () => {
    // Group C follow-up: when upload.php's response carries
    // extract.warning.kind='extraction_failed', the user must see a
    // toast naming the file. Without this the user just saw an empty
    // form with no explanation in a multi-file batch.
    assert.match(PANEL_JS, /extraction_failed/);
    assert.match(PANEL_JS, /Extraction failed for/);
});

test('panel.js: multi-file batch uploads in parallel via Promise.allSettled', () => {
    // Sequential for…of made a 3-file batch take 3× as long as a
    // 1-file upload because each uploadFile included a synchronous
    // VLM round-trip. Plan §6 Group C calls for Promise.allSettled.
    assert.match(PANEL_JS, /Promise\.allSettled\(files\.map\(/);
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
