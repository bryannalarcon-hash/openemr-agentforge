/**
 * refresh-token unit tests — verifies the 401 detection regex, the
 * single-retry contract, and that non-401 UpstreamError bypasses refresh.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { refreshOn401, makeTokenSwapper } from '../../../src/orchestrator/refresh-token.ts';
import { MockTokenSource } from '../../../src/fixtures/mocks/index.ts';
import { UpstreamError } from '../../../src/types/errors.ts';
import type { UserAuthToken } from '../../../src/types/oauth.ts';
import {
    patientId,
    siteId,
    userId,
} from '../../../src/types/ids.ts';

import { buildToolContext } from './_helpers.ts';

function userToken(): UserAuthToken {
    return {
        access_token: 'tok-1',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        scopes: [],
        userId: userId('u'),
        patientId: patientId('patient-elena-rivera'),
    };
}

test('refreshOn401: 401 once -> refresh + retry succeeds', async () => {
    const tokens = new MockTokenSource();
    let calls = 0;
    let token = userToken();
    const result = await refreshOn401(
        async () => {
            calls += 1;
            if (calls === 1) throw new UpstreamError('mock 401 unauthorized');
            return { status: 'ok' };
        },
        {
            tokens,
            getCurrentToken: () => token,
            applyRefreshedToken: (t) => {
                token = t;
            },
        },
    );
    assert.equal(result.status, 'ok');
    assert.equal(calls, 2);
    assert.equal(tokens.refreshCalls.length, 1);
});

test('refreshOn401: second 401 propagates', async () => {
    const tokens = new MockTokenSource();
    let token = userToken();
    await assert.rejects(
        refreshOn401(
            async () => {
                throw new UpstreamError('401 unauthorized');
            },
            {
                tokens,
                getCurrentToken: () => token,
                applyRefreshedToken: (t) => {
                    token = t;
                },
            },
        ),
        UpstreamError,
    );
    assert.equal(tokens.refreshCalls.length, 1);
});

test('refreshOn401: non-401 UpstreamError does NOT trigger refresh', async () => {
    const tokens = new MockTokenSource();
    let token = userToken();
    await assert.rejects(
        refreshOn401(
            async () => {
                throw new UpstreamError('mock network timeout');
            },
            {
                tokens,
                getCurrentToken: () => token,
                applyRefreshedToken: (t) => {
                    token = t;
                },
            },
        ),
        UpstreamError,
    );
    assert.equal(tokens.refreshCalls.length, 0);
});

test('makeTokenSwapper: hot-swaps authToken on a copied ToolContext', async () => {
    const { ctx } = await buildToolContext();
    const swapper = makeTokenSwapper(ctx);
    assert.equal(swapper.ctx.authToken, ctx.authToken);
    swapper.swap('new-token');
    assert.equal(swapper.ctx.authToken, 'new-token');
    // Original ctx untouched.
    assert.notEqual(ctx.authToken, 'new-token');
});

test('refreshOn401: custom is401 predicate is honored', async () => {
    const tokens = new MockTokenSource();
    let token = userToken();
    let calls = 0;
    const result = await refreshOn401(
        async () => {
            calls += 1;
            if (calls === 1) throw new UpstreamError('SESSION_EXPIRED');
            return { status: 'ok' };
        },
        {
            tokens,
            getCurrentToken: () => token,
            applyRefreshedToken: (t) => {
                token = t;
            },
            is401: (e) => /SESSION_EXPIRED/.test(e.message),
        },
    );
    assert.equal(result.status, 'ok');
    assert.equal(tokens.refreshCalls.length, 1);
    void siteId;
});
