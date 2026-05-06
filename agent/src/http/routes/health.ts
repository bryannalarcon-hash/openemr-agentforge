/**
 * Health endpoints — Kubernetes-convention split.
 *
 * `GET /health/live`  — always 200 if the process is alive. Cheap: never
 *                       touches Redis or external services. Use this for
 *                       liveness probes that should NEVER cause a restart
 *                       cascade when a dependency is degraded.
 * `GET /health/ready` — 200 only when every dependency the agent needs to
 *                       serve real traffic is wired (Redis pingable,
 *                       system-token mintable). 503 otherwise. Use this
 *                       for readiness probes that gate traffic at the
 *                       load-balancer.
 *
 * Back-compat aliases: `/health` mirrors `/health/live`, `/ready` mirrors
 * `/health/ready`. Existing curls and CI scripts keep working.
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

  // Liveness — never touches a dependency. The handler running at all is
  // the proof the process is alive. Used by k8s liveness probes / Railway
  // healthcheck so a redis hiccup never cascades into a restart loop.
  const live = (_req: Request, res: Response): void => {
    res.status(200).json({ status: 'ok' });
  };
  router.get('/health/live', live);
  // Back-compat: existing curls and CI checks still hit /health.
  router.get('/health', live);

  // Readiness — probes Redis + system-token. Used by load-balancer ready
  // gates so traffic only reaches the pod once dependencies are wired.
  const ready = async (_req: Request, res: Response): Promise<void> => {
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
  };
  router.get('/health/ready', ready);
  router.get('/ready', ready);

  return router;
}
