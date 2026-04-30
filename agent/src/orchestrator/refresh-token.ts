/**
 * Mid-conversation 401 handler.
 *
 * On any tool call that throws an `UpstreamError` whose message looks
 * like a 401 (per `is401()`), call `TokenSource.refreshUserToken` and
 * retry the dispatch exactly once. A second 401 propagates the
 * UpstreamError unchanged so the loop runner records it as a tool
 * failure and lets `LoopGuard.observe` count the error toward the
 * `MAX_TOOL_ERRORS` budget.
 *
 * @package   AgentForge
 */

import { UpstreamError } from '../types/errors.ts';
import type { TokenSource, UserAuthToken } from '../types/oauth.ts';
import type { ToolContext, ToolResult } from '../types/tools.ts';

/**
 * Hooks the orchestrator passes into the loop runner so the refresh path
 * can swap the user token in flight without the runner knowing about
 * `TokenSource` directly.
 */
export interface TokenRefreshHooks {
  readonly tokens: TokenSource;
  /** Returns the current user token. The orchestrator owns the storage. */
  getCurrentToken(): UserAuthToken;
  /**
   * Called after a successful refresh so the orchestrator can swap the
   * token everywhere it appears (ToolContext.authToken, ConversationState
   * if it tracks tokens, audit-log middleware, …).
   */
  applyRefreshedToken(refreshed: UserAuthToken): void;
  /**
   * Optional predicate override — defaults to matching "401" /
   * "unauthorized" in the error message. Tests inject a strict matcher.
   */
  is401?: (err: UpstreamError) => boolean;
}

const DEFAULT_401_MATCHER = /\b401\b|unauthorized/i;

function defaultIs401(err: UpstreamError): boolean {
  return DEFAULT_401_MATCHER.test(err.message);
}

/**
 * Run `dispatch`. If it throws an UpstreamError that looks like a 401:
 *   1. Call hooks.tokens.refreshUserToken with the current token.
 *   2. Apply the refreshed token through hooks.applyRefreshedToken.
 *   3. Retry `dispatch` exactly once.
 *   4. Propagate any subsequent error (including a second 401).
 *
 * If `dispatch` throws an UpstreamError that does NOT look like a 401,
 * the error is propagated immediately — only the 401 path retries.
 */
export async function refreshOn401(
  dispatch: () => Promise<ToolResult>,
  hooks: TokenRefreshHooks,
): Promise<ToolResult> {
  try {
    return await dispatch();
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err;
    const matcher = hooks.is401 ?? defaultIs401;
    if (!matcher(err)) throw err;

    // First 401 → refresh and retry exactly once.
    const current = hooks.getCurrentToken();
    const refreshed = await hooks.tokens.refreshUserToken(current);
    hooks.applyRefreshedToken(refreshed);
    return await dispatch();
  }
}

/**
 * A small helper that wraps a `ToolContext` so callers can swap the
 * `authToken` field without re-allocating the rest of the context. Used
 * by the orchestrator's `applyRefreshedToken` hook.
 */
export function makeTokenSwapper(ctx: ToolContext): {
  ctx: ToolContext;
  swap(token: string): void;
} {
  // ToolContext is treated as readonly by tools, but `authToken` must be
  // hot-swappable mid-conversation. We expose a tiny mutator + the
  // mutated ctx so the surface stays narrow.
  const mutable = { ...ctx };
  return {
    ctx: mutable,
    swap(token: string): void {
      mutable.authToken = token;
    },
  };
}
