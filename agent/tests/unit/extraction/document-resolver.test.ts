/**
 * Wave 1 Track A: DocumentResolver tests.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    InMemoryDocumentResolver,
    memoizingResolver,
} from '../../../src/extraction/document-resolver.ts';

test('InMemoryDocumentResolver: resolves seeded paths', async () => {
    const r = new InMemoryDocumentResolver([
        ['/var/openemr/documents/lab1.pdf', 'DocumentReference/lab1'],
        ['/var/openemr/documents/intake1.pdf', 'DocumentReference/intake1'],
    ]);
    assert.deepEqual(await r.resolve('/var/openemr/documents/lab1.pdf'), { documentId: 'DocumentReference/lab1' });
    assert.deepEqual(await r.resolve('/var/openemr/documents/intake1.pdf'), { documentId: 'DocumentReference/intake1' });
});

test('InMemoryDocumentResolver: throws on unknown path', async () => {
    const r = new InMemoryDocumentResolver([]);
    await assert.rejects(() => r.resolve('/var/openemr/documents/missing.pdf'), /no DocumentReference/);
});

test('memoizingResolver: resolves the same path only once', async () => {
    let calls = 0;
    const inner = {
        async resolve(path: string) {
            calls += 1;
            return { documentId: `id-for-${path}` };
        },
    };
    const memo = memoizingResolver(inner);
    const a = await memo.resolve('/p1');
    const b = await memo.resolve('/p1');
    const c = await memo.resolve('/p2');
    assert.deepEqual(a, b);
    assert.notDeepEqual(a, c);
    assert.equal(calls, 2, 'inner.resolve called once per unique path');
});
