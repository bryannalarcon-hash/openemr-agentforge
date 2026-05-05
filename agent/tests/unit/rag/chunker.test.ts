/**
 * Wave 1 Track B: corpus chunker tests.
 *
 * Asserts:
 *   - frontmatter parsing extracts required fields and rejects bad license
 *   - section-aware splitting on ## headers
 *   - chunk_id stable + unique per (guideline_id, section, idx)
 *   - real corpus files all chunk without throwing
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chunkDocument, parseFrontmatter } from '../../../src/rag/chunker.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CORPUS_DIR = join(HERE, '..', '..', '..', 'rag', 'corpus');

const minimalDoc = `---
guideline_id: test-1
version: '1.0'
section: Test
url: https://example.org
license: verbatim_pd
---

## Section A
This is the first sentence. This is the second sentence.

## Section B
Second section first sentence. Second section second sentence.
`;

test('parseFrontmatter: extracts required fields', () => {
    const { metadata, body } = parseFrontmatter(minimalDoc);
    assert.equal(metadata.guideline_id, 'test-1');
    assert.equal(metadata.version, '1.0');
    assert.equal(metadata.url, 'https://example.org');
    assert.equal(metadata.license, 'verbatim_pd');
    assert.ok(body.includes('Section A'));
});

test('parseFrontmatter: rejects bad license value', () => {
    const bad = minimalDoc.replace('license: verbatim_pd', 'license: copyrighted_no_quote');
    assert.throws(() => parseFrontmatter(bad), /invalid license/);
});

test('parseFrontmatter: rejects missing required field', () => {
    const bad = minimalDoc.replace(/^url:.*$/m, '');
    assert.throws(() => parseFrontmatter(bad), /missing field 'url'/);
});

test('chunkDocument: produces section-aware chunks with stable ids', () => {
    const chunks = chunkDocument(minimalDoc);
    assert.ok(chunks.length >= 2, `expected ≥2 chunks, got ${chunks.length}`);
    const ids = new Set(chunks.map((c) => c.chunk_id));
    assert.equal(ids.size, chunks.length, 'chunk_ids must be unique');
    for (const c of chunks) {
        assert.match(c.chunk_id, /^test-1:section-[ab]:\d+$/);
        assert.equal(c.guideline_id, 'test-1');
        assert.ok(c.token_count > 0);
    }
});

test('chunkDocument: every real corpus file chunks without error', () => {
    const files = readdirSync(CORPUS_DIR).filter((f) => f.endsWith('.md'));
    assert.ok(files.length >= 8, `expected ≥8 corpus files, got ${files.length}`);
    let totalChunks = 0;
    for (const file of files) {
        const raw = readFileSync(join(CORPUS_DIR, file), 'utf8');
        const chunks = chunkDocument(raw);
        assert.ok(chunks.length > 0, `${file} produced 0 chunks`);
        totalChunks += chunks.length;
    }
    assert.ok(totalChunks > 30, `expected >30 total chunks across corpus, got ${totalChunks}`);
});
