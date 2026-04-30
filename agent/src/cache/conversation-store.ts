/**
 * ConversationStore (Redis-backed). Persists chat-turn state per
 * conversationId with a sliding-window TTL refreshed on `touch()`.
 *
 * Default sliding-window TTL is 30 minutes (PRD §6 S4 #7). The window is
 * configurable per-instance to support tests + future tuning.
 *
 * @package   AgentForge
 */

import type { ConversationStore } from '../types/cache.ts';
import type { ConversationState } from '../types/conversation.ts';
import type { ConversationId } from '../types/ids.ts';
import type { RedisLike } from './redis-client.ts';

export const DEFAULT_CONVERSATION_TTL_SECONDS = 30 * 60;

export function conversationKey(id: ConversationId): string {
  return `conversation:${id}`;
}

export interface RedisConversationStoreOptions {
  /** Sliding-window TTL applied on `put()` and refreshed on `touch()`. */
  slidingWindowSeconds?: number;
  /**
   * Clock injector — defaults to `Date.now`. Tests inject a fake clock so
   * `lastActivityAt` / `ttlExpiresAt` are deterministic.
   */
  now?: () => Date;
}

export class RedisConversationStore implements ConversationStore {
  private readonly redis: RedisLike;
  private readonly slidingWindowSeconds: number;
  private readonly now: () => Date;

  constructor(redis: RedisLike, options: RedisConversationStoreOptions = {}) {
    this.redis = redis;
    this.slidingWindowSeconds =
      options.slidingWindowSeconds ?? DEFAULT_CONVERSATION_TTL_SECONDS;
    this.now = options.now ?? (() => new Date());
  }

  async get(id: ConversationId): Promise<ConversationState | null> {
    const raw = await this.redis.get(conversationKey(id));
    if (!raw) {
      return null;
    }
    return JSON.parse(raw) as ConversationState;
  }

  async put(state: ConversationState): Promise<void> {
    const key = conversationKey(state.id);
    const payload = JSON.stringify(state);
    await this.redis.setex(key, this.slidingWindowSeconds, payload);
  }

  /**
   * Sliding-window refresh. Reads the current state, updates
   * `lastActivityAt` + `ttlExpiresAt`, and re-writes with a fresh TTL.
   * No-op (resolves to undefined) if the key has already expired.
   */
  async touch(id: ConversationId): Promise<void> {
    const existing = await this.get(id);
    if (!existing) {
      return;
    }
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.slidingWindowSeconds * 1000);
    const refreshed: ConversationState = {
      ...existing,
      lastActivityAt: now.toISOString(),
      ttlExpiresAt: expiresAt.toISOString(),
    };
    await this.put(refreshed);
  }
}
