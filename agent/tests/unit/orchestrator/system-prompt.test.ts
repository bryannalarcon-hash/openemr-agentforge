/**
 * System-prompt unit tests.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    buildSystemPrompt,
    REFUSAL_INVARIANTS,
} from '../../../src/orchestrator/system-prompt.ts';

test('system-prompt: chat mode embeds all 6 §5.4a refusal invariants', () => {
    const rendered = buildSystemPrompt({
        mode: 'chat',
        summaryCard: 'Patient: Test\nActive problems: (none)',
    });
    assert.equal(REFUSAL_INVARIANTS.length, 6);
    for (const inv of REFUSAL_INVARIANTS) {
        assert.match(rendered, inv.match, `missing invariant ${inv.id}`);
    }
});

test('system-prompt: briefing mode also embeds all 6 invariants', () => {
    const rendered = buildSystemPrompt({
        mode: 'briefing',
        summaryCard: 'Patient: Test',
    });
    for (const inv of REFUSAL_INVARIANTS) {
        assert.match(rendered, inv.match, `missing invariant ${inv.id}`);
    }
});

test('system-prompt: briefing includes appointment reason text + specialty', () => {
    const rendered = buildSystemPrompt({
        mode: 'briefing',
        summaryCard: '...',
        appointmentReason: { system: 'http://snomed.info/sct', code: '44054006', display: 'Diabetes mellitus type 2' },
        practitionerSpecialty: 'Endocrinology',
        practitionerName: 'Okonkwo',
    });
    assert.match(rendered, /Reason for visit: Diabetes mellitus type 2/);
    assert.match(rendered, /\[code=44054006\]/);
    assert.match(rendered, /You are briefing Dr\. Okonkwo, Endocrinology\./);
});

test('system-prompt: briefing falls back to reasonText when reasonCode absent', () => {
    const rendered = buildSystemPrompt({
        mode: 'briefing',
        summaryCard: '...',
        appointmentReasonText: 'Acute back pain',
    });
    assert.match(rendered, /Reason for visit: Acute back pain/);
});

test('system-prompt: chat mode does not include visit framing block', () => {
    const rendered = buildSystemPrompt({
        mode: 'chat',
        summaryCard: '...',
        appointmentReasonText: 'should not appear',
        practitionerSpecialty: 'should not appear either',
    });
    assert.doesNotMatch(rendered, /Visit framing/);
});

test('system-prompt: includes the supplied summary card verbatim', () => {
    const card = 'Patient: Demo\nMRN 12345';
    const rendered = buildSystemPrompt({ mode: 'chat', summaryCard: card });
    assert.ok(rendered.includes(card), 'summary card must be embedded verbatim');
});
