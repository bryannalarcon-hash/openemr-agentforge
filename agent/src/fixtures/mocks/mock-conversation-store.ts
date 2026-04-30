/**
 * MockConversationStore — in-memory ConversationStore. `touch` extends
 * lastActivityAt by one minute (sliding-window stand-in for the real
 * Redis TTL refresh).
 *
 * @package   AgentForge
 */

import type { ConversationStore } from '../../types/cache.ts';
import type { ConversationState } from '../../types/conversation.ts';
import type { ConversationId } from '../../types/ids.ts';

const SLIDING_WINDOW_MS = 60_000;

export class MockConversationStore implements ConversationStore {
  private readonly store = new Map<string, ConversationState>();

  async get(id: ConversationId): Promise<ConversationState | null> {
    return this.store.get(id) ?? null;
  }

  async put(state: ConversationState): Promise<void> {
    this.store.set(state.id, state);
  }

  async touch(id: ConversationId): Promise<void> {
    const existing = this.store.get(id);
    if (!existing) return;
    const newExpiry = new Date(Date.now() + SLIDING_WINDOW_MS).toISOString();
    this.store.set(id, {
      ...existing,
      lastActivityAt: new Date().toISOString(),
      ttlExpiresAt: newExpiry,
    });
  }

  reset(): void {
    this.store.clear();
  }

  size(): number {
    return this.store.size;
  }
}
