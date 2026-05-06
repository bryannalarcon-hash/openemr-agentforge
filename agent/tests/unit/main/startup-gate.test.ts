/**
 * Lock down the production-startup safety gate. The agent must
 * REFUSE to start when AGENT_DEPLOYMENT=prod AND
 * EXTRACT_TEST_OVERRIDE=allow are both set — the override is a
 * test-only knob that production deploys must never enable.
 *
 * We exercise `refuseProdWithTestOverride` directly against an
 * injected env so the test can assert process.exit was called
 * without actually killing the test runner.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { refuseProdWithTestOverride } from '../../../src/main.ts';

interface ExitInterceptor {
    called: boolean;
    code: number | null;
    restore(): void;
}

function interceptExit(): ExitInterceptor {
    const original = process.exit;
    const state: ExitInterceptor = {
        called: false,
        code: null,
        restore() {
            process.exit = original;
        },
    };
    process.exit = ((code?: number) => {
        state.called = true;
        state.code = code ?? 0;
        // Throw so the caller stops execution like a real process.exit
        // would; the test catches it.
        throw new Error('__intercepted_process_exit__');
    }) as typeof process.exit;
    return state;
}

function muteConsoleError(): () => void {
    const original = console.error;
    console.error = () => {};
    return () => { console.error = original; };
}

test('refuseProdWithTestOverride: prod + override → process.exit(1)', () => {
    const exitTrap = interceptExit();
    const restoreErr = muteConsoleError();
    try {
        assert.throws(() => {
            refuseProdWithTestOverride({
                AGENT_DEPLOYMENT: 'prod',
                EXTRACT_TEST_OVERRIDE: 'allow',
            } as NodeJS.ProcessEnv);
        }, /__intercepted_process_exit__/);
        assert.equal(exitTrap.called, true);
        assert.equal(exitTrap.code, 1);
    } finally {
        restoreErr();
        exitTrap.restore();
    }
});

test('refuseProdWithTestOverride: prod alone (no override) → starts normally', () => {
    const exitTrap = interceptExit();
    try {
        refuseProdWithTestOverride({
            AGENT_DEPLOYMENT: 'prod',
        } as NodeJS.ProcessEnv);
        assert.equal(exitTrap.called, false,
            'prod without override must allow startup');
    } finally {
        exitTrap.restore();
    }
});

test('refuseProdWithTestOverride: dev + override → starts normally', () => {
    const exitTrap = interceptExit();
    try {
        refuseProdWithTestOverride({
            AGENT_DEPLOYMENT: 'dev',
            EXTRACT_TEST_OVERRIDE: 'allow',
        } as NodeJS.ProcessEnv);
        assert.equal(exitTrap.called, false,
            'override is permitted in non-prod deploys');
    } finally {
        exitTrap.restore();
    }
});

test('refuseProdWithTestOverride: NODE_ENV=production alone is NOT enough to trigger the gate', () => {
    // install-local.sh writes NODE_ENV=production for local dev boxes;
    // gating on NODE_ENV would refuse to start the dev agent. The gate
    // intentionally checks AGENT_DEPLOYMENT, not NODE_ENV.
    const exitTrap = interceptExit();
    try {
        refuseProdWithTestOverride({
            NODE_ENV: 'production',
            EXTRACT_TEST_OVERRIDE: 'allow',
        } as NodeJS.ProcessEnv);
        assert.equal(exitTrap.called, false,
            'NODE_ENV=production must not trigger the gate — only AGENT_DEPLOYMENT=prod does');
    } finally {
        exitTrap.restore();
    }
});

test('refuseProdWithTestOverride: empty env → starts normally', () => {
    const exitTrap = interceptExit();
    try {
        refuseProdWithTestOverride({} as NodeJS.ProcessEnv);
        assert.equal(exitTrap.called, false);
    } finally {
        exitTrap.restore();
    }
});
