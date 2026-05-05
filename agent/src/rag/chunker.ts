/**
 * Section-aware markdown chunker for the W2 corpus.
 *
 * Strategy:
 *   1. Parse YAML frontmatter (between leading `---` lines) into metadata.
 *   2. Split body into "sections" at top-level (## or ###) headers.
 *   3. Within each section, accumulate ~400 token chunks with 50-token
 *      overlap. Tokens are approximated as words / 0.75 (≈ Claude's
 *      char-to-token ratio for English).
 *
 * Each chunk receives a stable id of the form `${guideline_id}:${anchor}:${idx}`
 * where anchor is the slugified section header. The id round-trips
 * cleanly into the citation contract `field_or_chunk_id`.
 *
 * @package   AgentForge
 */

import type { CorpusChunk, CorpusMetadata } from './types.ts';

const TARGET_TOKENS = 400;
const OVERLAP_TOKENS = 50;
const TOKENS_PER_WORD = 1 / 0.75; // 0.75 words per token (English)

interface ParsedDoc {
    metadata: CorpusMetadata;
    body: string;
}

export function parseFrontmatter(raw: string): ParsedDoc {
    const lines = raw.split(/\r?\n/);
    if (lines[0]?.trim() !== '---') {
        throw new Error('chunker: missing frontmatter opening ---');
    }
    let i = 1;
    const fmLines: string[] = [];
    while (i < lines.length && lines[i]?.trim() !== '---') {
        fmLines.push(lines[i] ?? '');
        i += 1;
    }
    if (i >= lines.length) {
        throw new Error('chunker: missing frontmatter closing ---');
    }
    const body = lines.slice(i + 1).join('\n').trim();

    const meta: Record<string, string> = {};
    for (const line of fmLines) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
        if (m && m[1] !== undefined) {
            // Strip surrounding quotes if present.
            const v = (m[2] ?? '').trim().replace(/^['"](.*)['"]$/, '$1');
            meta[m[1]] = v;
        }
    }

    const required: Array<keyof CorpusMetadata> = ['guideline_id', 'version', 'section', 'url', 'license'];
    for (const k of required) {
        if (typeof meta[k] !== 'string' || meta[k] === '') {
            throw new Error(`chunker: frontmatter missing field '${k}'`);
        }
    }
    if (meta['license'] !== 'verbatim_pd' && meta['license'] !== 'paraphrase_cited') {
        throw new Error(`chunker: invalid license '${meta['license']}'`);
    }
    const metadata: CorpusMetadata = {
        guideline_id: meta['guideline_id'] as string,
        version: meta['version'] as string,
        section: meta['section'] as string,
        url: meta['url'] as string,
        license: meta['license'] as 'verbatim_pd' | 'paraphrase_cited',
    };
    if (typeof meta['authority'] === 'string') {
        metadata.authority = meta['authority'];
    }
    return { metadata, body };
}

interface SectionChunk {
    anchor: string;
    title: string;
    text: string;
}

function slugify(s: string): string {
    return s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || 'section';
}

function splitSections(body: string): SectionChunk[] {
    // Split on lines beginning with ## or ### (markdown subheadings).
    const lines = body.split(/\r?\n/);
    const sections: SectionChunk[] = [];
    let current: SectionChunk = { anchor: 'preamble', title: 'preamble', text: '' };
    for (const line of lines) {
        const m = /^##+\s+(.+?)\s*$/.exec(line);
        if (m && m[1] !== undefined) {
            if (current.text.trim().length > 0) {
                sections.push({ ...current, text: current.text.trim() });
            }
            const title = m[1];
            current = { anchor: slugify(title), title, text: '' };
        } else {
            current.text += line + '\n';
        }
    }
    if (current.text.trim().length > 0) {
        sections.push({ ...current, text: current.text.trim() });
    }
    return sections;
}

function tokenCount(text: string): number {
    const words = text.split(/\s+/).filter((w) => w.length > 0).length;
    return Math.ceil(words * TOKENS_PER_WORD);
}

function chunkSection(section: SectionChunk, metadata: CorpusMetadata): CorpusChunk[] {
    const sentences = section.text.split(/(?<=[.!?])\s+(?=[A-Z0-9])/g);
    const chunks: CorpusChunk[] = [];
    let buf: string[] = [];
    let bufTokens = 0;
    let idx = 0;

    const flush = () => {
        if (buf.length === 0) {
            return;
        }
        const text = buf.join(' ').trim();
        chunks.push({
            chunk_id: `${metadata.guideline_id}:${section.anchor}:${idx}`,
            guideline_id: metadata.guideline_id,
            section: section.title,
            text,
            token_count: tokenCount(text),
            metadata,
        });
        idx += 1;
    };

    for (const sentence of sentences) {
        const sTokens = tokenCount(sentence);
        if (bufTokens + sTokens > TARGET_TOKENS && buf.length > 0) {
            flush();
            // Carry overlap: keep last few sentences whose total tokens
            // approximate OVERLAP_TOKENS.
            const carry: string[] = [];
            let carryTokens = 0;
            for (let i = buf.length - 1; i >= 0 && carryTokens < OVERLAP_TOKENS; i -= 1) {
                const pieceText = buf[i] ?? '';
                if (pieceText === '') continue;
                carry.unshift(pieceText);
                carryTokens += tokenCount(pieceText);
            }
            buf = carry;
            bufTokens = carryTokens;
        }
        buf.push(sentence);
        bufTokens += sTokens;
    }
    flush();

    return chunks;
}

export function chunkDocument(raw: string): CorpusChunk[] {
    const { metadata, body } = parseFrontmatter(raw);
    const sections = splitSections(body);
    const chunks: CorpusChunk[] = [];
    for (const section of sections) {
        chunks.push(...chunkSection(section, metadata));
    }
    return chunks;
}
