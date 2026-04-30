/**
 * `GET /health`  — always 200 if the process is alive.
 * `GET /ready`   — 200 if Redis is reachable AND a system token can be
 *                  minted; otherwise 503.
 *
 * The check probes are dependency-injected so the readiness signal stays
 * cheap (PING + cached system-token mint) and so tests can drive failure
 * modes deterministically without standing up real infrastructure.
 *
 * @package   AgentForge
 */

import { Router, type Request, type Response } from 'express';

import type { TokenSource } from '../../types/oauth.ts';

export interface RedisProbe {
  ping(): Promise<string>;
}

export interface HealthRoutesDeps {
  /** Redis client — only the `ping()` method is used. */
  redis: RedisProbe;
  /** S3 token source — `getSystemToken()` must succeed for ready=true. */
  tokenSource: TokenSource;
}

interface ReadinessResult {
  redis: 'ok' | 'down';
  systemToken: 'ok' | 'unmintable';
}

async function probeRedis(redis: RedisProbe): Promise<'ok' | 'down'> {
  try {
    const reply = await redis.ping();
    return reply === 'PONG' || reply === 'pong' ? 'ok' : 'down';
  } catch {
    return 'down';
  }
}

async function probeSystemToken(tokenSource: TokenSource): Promise<'ok' | 'unmintable'> {
  try {
    const token = await tokenSource.getSystemToken();
    return token.access_token.length > 0 ? 'ok' : 'unmintable';
  } catch {
    return 'unmintable';
  }
}

export function buildHealthRoutes(deps: HealthRoutesDeps): Router {
  const router = Router();

  // /health is intentionally trivial — the bare fact that this handler ran
  // means the process is alive and the HTTP listener is accepting traffic.
  router.get('/health', (_req: Request, res: Response): void => {
    res.status(200).json({ status: 'ok' });
  });

  router.get('/ready', async (_req: Request, res: Response): Promise<void> => {
    const [redisStatus, tokenStatus] = await Promise.all([
      probeRedis(deps.redis),
      probeSystemToken(deps.tokenSource),
    ]);
    const result: ReadinessResult = {
      redis: redisStatus,
      systemToken: tokenStatus,
    };
    const allOk = redisStatus === 'ok' && tokenStatus === 'ok';
    res.status(allOk ? 200 : 503).json({
      status: allOk ? 'ready' : 'not_ready',
      checks: result,
    });
  });

  return router;
}
