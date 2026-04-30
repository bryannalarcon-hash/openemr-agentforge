/**
 * Public barrel for the S11 HTTP API. Importers should pull from here
 * rather than reaching into individual route/middleware modules.
 *
 * @package   AgentForge
 */

export { buildServer, type BuildServerDeps, type BuiltServer } from './server.ts';

export {
  buildAuthMiddleware,
  requirePrincipal,
  type ResolvedPrincipal,
  type ValidateToken,
} from './middleware/auth.ts';

export {
  buildTracingMiddleware,
  currentRequestSpan,
  type TracingDeps,
} from './middleware/tracing.ts';

export { buildErrorHandler, type ErrorBody } from './middleware/error-handler.ts';

export { buildHealthRoutes, type HealthRoutesDeps, type RedisProbe } from './routes/health.ts';
export { buildBriefingRoutes, type BriefingRoutesDeps } from './routes/briefing.ts';
export { buildChatRoutes, type ChatRoutesDeps } from './routes/chat.ts';
