/**
 * Conversation-scoped extraction store.
 *
 * Backs the "Accept-for-Conversation" upload outcome. The PHP review
 * handler POSTs the validated extraction JSON to /extraction/session,
 * which writes it here keyed by `(conversationId, documentId)` with TTL
 * = CONV_EXTRACTION_TTL_SEC (default 24h).
 *
 * The W2 supervisor's intake-extractor node reads this store FIRST in its
 * three-tier cache lookup (session → DB → VLM cold path). When the
 * conversation ends, `clearConversation()` purges all keys for that
 * conversation.
 *
 * Key shape: `extraction:conv:{conversationId}:{documentId}`
 *
 * @package   AgentForge
 */

import type { RedisLike } from '../cache/redis-client.ts';
import type { ExtractionResult, ExtractionSessionStore } from './types.ts';

const KEY_PREFIX = 'extraction:conv';
const DEFAULT_TTL_SEC = 86_400;

export interface BuildExtractionSessionStoreDeps {
    readonly redis: RedisLike;
    /** Override CONV_EXTRACTION_TTL_SEC (defaults to env var or 24h). */
    readonly ttlSec?: number;
}

function key(conversationId: string, documentId: string): string {
    return `${KEY_PREFIX}:${conversationId}:${documentId}`;
}

function scanKey(conversationId: string): string {
    return `${KEY_PREFIX}:${conversationId}:*`;
}

export function buildExtractionSessionStore(
    deps: BuildExtractionSessionStoreDeps,
): ExtractionSessionStore {
    const ttl =
        deps.ttlSec
        ?? (Number(process.env['CONV_EXTRACTION_TTL_SEC'] ?? DEFAULT_TTL_SEC) || DEFAULT_TTL_SEC);

    return {
        async get({ conversationId, documentId }) {
            const raw = await deps.redis.get(key(conversationId, documentId));
            if (raw === null) {
                return null;
            }
            try {
                return JSON.parse(raw) as ExtractionResult;
            } catch {
                // Corrupted entry — treat as miss; do not throw, just observe.
                return null;
            }
        },

        async put({ conversationId, documentId, result }) {
            await deps.redis.set(key(conversationId, documentId), JSON.stringify(result), 'EX', ttl);
        },

        async clearConversation({ conversationId }) {
            // SCAN is preferred over KEYS in production; ioredis-mock supports both.
            const stream = deps.redis.scanStream({ match: scanKey(conversationId), count: 100 });
            const toDelete: string[] = [];
            await new Promise<void>((resolve, reject) => {
                stream.on('data', (resultKeys: string[]) => {
                    for (const k of resultKeys) {
                        toDelete.push(k);
                    }
                });
                stream.on('end', () => resolve());
                stream.on('error', (err) => reject(err));
            });
            if (toDelete.length > 0) {
                await deps.redis.del(...toDelete);
            }
        },
    };
}
