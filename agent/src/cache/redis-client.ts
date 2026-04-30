/**
 * Redis client factory. One shared connection per process; tests opt into
 * an `ioredis-mock` substitution so they remain hermetic.
 *
 * Configuration:
 *   REDIS_URL          — full connection string. Falls back to `redis://localhost:6379`.
 *   REDIS_USE_MOCK=1   — instantiate `ioredis-mock` instead. Test harnesses
 *                        should prefer passing `mock: true` directly to
 *                        `createRedisClient` rather than relying on env.
 *
 * @package   AgentForge
 */

import IORedis, { type Redis as IORedisInstance, type RedisOptions } from 'ioredis';
import RedisMock from 'ioredis-mock';

export type RedisLike = IORedisInstance;

export interface CreateRedisClientOptions {
  /** When true, returns an `ioredis-mock` instance (in-memory, no socket). */
  mock?: boolean;
  /** Explicit connection URL. Overrides the `REDIS_URL` env var. */
  url?: string;
  /** Forwarded to ioredis. */
  options?: RedisOptions;
}

const DEFAULT_URL = 'redis://localhost:6379';

function resolveMock(options: CreateRedisClientOptions): boolean {
  if (typeof options.mock === 'boolean') {
    return options.mock;
  }
  return process.env['REDIS_USE_MOCK'] === '1';
}

function resolveUrl(options: CreateRedisClientOptions): string {
  return options.url ?? process.env['REDIS_URL'] ?? DEFAULT_URL;
}

/**
 * Build a Redis client. Returns the real `ioredis` connection by default; when
 * `mock` is true (or `REDIS_USE_MOCK=1`) returns an `ioredis-mock` instance
 * that satisfies the same surface API used elsewhere in this layer.
 */
export function createRedisClient(options: CreateRedisClientOptions = {}): RedisLike {
  if (resolveMock(options)) {
    // ioredis-mock's constructor signature mirrors ioredis; we deliberately
    // accept the type-cast at the boundary so the rest of the cache layer
    // sees a single `RedisLike` shape.
    return new RedisMock() as unknown as RedisLike;
  }

  const url = resolveUrl(options);
  if (options.options) {
    return new IORedis(url, options.options);
  }
  return new IORedis(url);
}

/**
 * Convenience helper: build a hermetic in-memory client. Tests should use
 * this instead of importing `ioredis-mock` directly so the mock stays a
 * single-source-of-truth dependency.
 */
export function createInMemoryRedisClient(): RedisLike {
  return createRedisClient({ mock: true });
}
