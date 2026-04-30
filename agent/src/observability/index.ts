/**
 * Barrel for agent/src/observability. Re-exports the public surface of S7.
 *
 * Usage:
 *   import { buildTracer, withSpan, currentSpan } from '../observability/index.ts';
 *
 * @package   AgentForge
 */

export {
  buildTracer,
  NoOpTracerInstance,
  type ObservabilityEnv,
} from './tracer.ts';

export {
  withSpan,
  currentSpan,
  currentContext,
  type SpanContext,
} from './context.ts';

export {
  scrubAttrs,
  scrubPayload,
  isSafeKey,
  SAFE_KEYS,
  PHI_KEY_PATTERN,
} from './scrubber.ts';

export {
  wrapAnthropicMessages,
  type AnthropicMessages,
  type AnthropicCreateParams,
  type AnthropicMessage,
} from './llm-middleware.ts';
