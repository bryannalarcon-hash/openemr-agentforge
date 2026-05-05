/**
 * Observability eval runner (S7).
 *
 * Exercises the scrubber, context propagation, tracer, and LLM middleware
 * using a MockTracer so no live Langfuse or Anthropic connection is needed.
 *
 * Eval cases (14 total):
 *   - 4 tracer tests (single, nested, error status, attribute set)
 *   - 3 middleware tests (input+output, token counts, cache tokens)
 *   - 4 scrubber tests (name PHI, contact PHI, clinical PHI, FHIR never sent)
 *   - 2 propagation tests (parent/child, null outside span)
 *   - 1 no-op fallback test (LANGFUSE_BASE_URL unset)
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import { shapeMatchJudge } from '../../../src/eval/judge-fns.ts';
import { type ExecuteResult, judgeSelector } from '../../../src/eval/runner.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { currentSpan, withSpan } from '../../../src/observability/context.ts';
import {
  summarizeForGeneration,
  wrapAnthropicMessages,
  type AnthropicCreateParams,
  type AnthropicMessage,
  type AnthropicMessages,
} from '../../../src/observability/llm-middleware.ts';
import { scrubAttrs, scrubPayload } from '../../../src/observability/scrubber.ts';
import { buildTracer, NoOpTracerInstance } from '../../../src/observability/tracer.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

// ---------------------------------------------------------------------------
// Stub AnthropicMessages factory
// ---------------------------------------------------------------------------

function makeStubMessages(overrides: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  content: Array<{ type: string; text: string }>;
  model: string;
}): AnthropicMessages {
  return {
    async create(params: AnthropicCreateParams): Promise<AnthropicMessage> {
      return {
        id: 'msg-eval',
        model: params.model,
        role: 'assistant',
        content: overrides.content,
        stop_reason: 'end_turn',
        usage: {
          input_tokens: overrides.inputTokens,
          output_tokens: overrides.outputTokens,
          ...(overrides.cacheReadTokens !== undefined
            ? { cache_read_input_tokens: overrides.cacheReadTokens }
            : {}),
          ...(overrides.cacheWriteTokens !== undefined
            ? { cache_creation_input_tokens: overrides.cacheWriteTokens }
            : {}),
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Execute function — dispatches on input.operation
// ---------------------------------------------------------------------------

type CaseInput = {
  operation: string;
  [key: string]: unknown;
};

async function execute(rawInput: unknown): Promise<unknown | ExecuteResult> {
  const input = rawInput as CaseInput;

  // ---- TRACER operations ----

  if (input.operation === 'trace') {
    const tracer = new MockTracer();
    const spanName = input.spanName as string;
    const attrs = (input.attrs as Record<string, unknown>) ?? {};
    const throwError = input.throwError === true;
    const returnValue = input.returnValue;
    const errorMessage = (input.errorMessage as string) ?? 'test error';

    let threwError = false;
    try {
      await tracer.trace(spanName, async (span) => {
        for (const [k, v] of Object.entries(attrs)) {
          span.setAttribute(k, v);
        }
        if (throwError) throw new Error(errorMessage);
        return returnValue;
      });
    } catch {
      threwError = true;
    }

    const first = tracer.spans[0];
    return {
      spansRecorded: tracer.spans.length,
      firstSpanName: first?.name,
      firstSpanStatus: first?.status,
      firstSpanEnded: first?.ended ?? false,
      returnValue: threwError ? undefined : returnValue,
      threwError,
    };
  }

  if (input.operation === 'nested-trace') {
    const tracer = new MockTracer();
    const outerName = input.outerName as string;
    const innerName = input.innerName as string;

    await tracer.trace(outerName, async () => {
      await tracer.trace(innerName, async () => 'inner');
    });

    const names = tracer.spans.map((s) => s.name);
    return {
      spansRecorded: tracer.spans.length,
      hasOuterSpan: names.includes(outerName),
      hasInnerSpan: names.includes(innerName),
      allEnded: tracer.spans.every((s) => s.ended),
    };
  }

  if (input.operation === 'startSpan') {
    const tracer = new MockTracer();
    const spanName = input.spanName as string;
    const initialAttrs = (input.initialAttrs as Record<string, unknown>) ?? {};
    const extraAttrs = input.extraAttrs as Array<{ key: string; value: unknown }>;

    const span = tracer.startSpan(spanName, initialAttrs);
    for (const { key, value } of extraAttrs) {
      span.setAttribute(key, value);
    }
    span.setStatus('ok');
    span.end();

    const recorded = tracer.spans[0];
    const attrs = recorded?.attributes ?? {};
    return {
      spansRecorded: tracer.spans.length,
      firstSpanName: recorded?.name,
      hasPatientId: 'patientId' in attrs,
      hasDurationMs: 'durationMs' in attrs,
      hasModel: 'model' in attrs,
      hasTokensUsed: 'tokensUsed' in attrs,
      hasPatientName: 'patientName' in attrs,
    };
  }

  // ---- MIDDLEWARE operations ----

  if (input.operation === 'llm-call') {
    const tracer = new MockTracer();
    const model = input.model as string;
    const messages = input.messages as Array<{ role: string; content: string }>;
    const responseContent = input.responseContent as Array<{ type: string; text: string }>;
    const inputTokens = input.inputTokens as number;
    const outputTokens = input.outputTokens as number;
    const cacheReadTokens = input.cacheReadTokens as number | undefined;
    const cacheWriteTokens = input.cacheWriteTokens as number | undefined;

    const stub = makeStubMessages({
      model,
      content: responseContent,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    });

    // Wrapper is now a pass-through; recording is the caller's job. Mirror
    // what the orchestrator does (summarize the call, record the generation)
    // so the eval still validates the end-to-end recording surface.
    const wrapped = wrapAnthropicMessages(stub, tracer);
    const params = { model, messages };
    const response = await wrapped(params);
    const summary = summarizeForGeneration(params, response);
    tracer.recordGeneration({
      model,
      input: summary.input,
      output: summary.output,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      ...(response.usage.cache_read_input_tokens !== undefined
        ? { cacheReadTokens: response.usage.cache_read_input_tokens }
        : {}),
      ...(response.usage.cache_creation_input_tokens !== undefined
        ? { cacheWriteTokens: response.usage.cache_creation_input_tokens }
        : {}),
    });

    const gen = tracer.generations[0];
    return {
      generationsRecorded: tracer.generations.length,
      model: gen?.model,
      inputTokens: gen?.inputTokens,
      outputTokens: gen?.outputTokens,
      cacheReadTokens: gen?.cacheReadTokens ?? null,
      cacheWriteTokens: gen?.cacheWriteTokens ?? null,
      hasOutput: gen?.output !== undefined && gen.output !== null,
    };
  }

  // ---- SCRUBBER operations ----

  if (input.operation === 'scrubAttrs') {
    const attrs = input.attrs as Record<string, unknown>;
    const result = scrubAttrs(attrs);
    // Return a shape-match-friendly result describing which keys survived
    const output: Record<string, boolean> = {};
    for (const key of Object.keys(attrs)) {
      // camelCase the key to match expected shape
      const flagKey = `has${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      output[flagKey] = Object.prototype.hasOwnProperty.call(result, key);
    }
    return output;
  }

  if (input.operation === 'scrubPayload') {
    const payload = input.payload as Record<string, unknown>;
    const result = scrubPayload(payload) as Record<string, unknown>;
    const output: Record<string, boolean> = {};
    for (const key of Object.keys(payload)) {
      const flagKey = `has${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      output[flagKey] = Object.prototype.hasOwnProperty.call(result, key);
    }
    return output;
  }

  // ---- PROPAGATION operations ----

  if (input.operation === 'propagation') {
    const tracer = new MockTracer();
    const outerName = input.outerName as string;
    const innerName = input.innerName as string;

    let outerSpanSeen = false;
    let innerSpanSeen = false;
    let spansAreDifferent = false;
    let outerStillActiveAfterInner = false;

    await withSpan(tracer, outerName, {}, async (outerSpan) => {
      outerSpanSeen = currentSpan() !== null;
      const spanBeforeInner = currentSpan();

      await withSpan(tracer, innerName, {}, async (innerSpan) => {
        innerSpanSeen = currentSpan() !== null;
        spansAreDifferent = outerSpan !== innerSpan;
        return undefined;
      });

      const spanAfterInner = currentSpan();
      outerStillActiveAfterInner = spanBeforeInner === spanAfterInner;
      return undefined;
    });

    return {
      outerSpanSeen,
      innerSpanSeen,
      spansAreDifferent,
      outerStillActiveAfterInner,
    };
  }

  if (input.operation === 'currentSpan-outside') {
    const spanValue = currentSpan();
    return { spanIsNull: spanValue === null };
  }

  // ---- NO-OP FALLBACK ----

  if (input.operation === 'no-op-fallback') {
    const env = (input.env as Record<string, string | undefined>) ?? {};
    const tracer = buildTracer(env);

    const isNoOp = tracer === NoOpTracerInstance;
    let traceCompletedWithoutError = false;
    let returnValue: unknown = undefined;
    let recordGenerationCompletedWithoutError = false;

    try {
      returnValue = await tracer.trace('noop-test', async () => 'noop-result');
      traceCompletedWithoutError = true;
    } catch {
      traceCompletedWithoutError = false;
    }

    try {
      tracer.recordGeneration({
        model: 'm',
        input: [],
        output: '',
        inputTokens: 0,
        outputTokens: 0,
      });
      recordGenerationCompletedWithoutError = true;
    } catch {
      recordGenerationCompletedWithoutError = false;
    }

    return {
      isNoOp,
      traceCompletedWithoutError,
      recordGenerationCompletedWithoutError,
      returnValue,
    };
  }

  throw new Error(`Unknown operation: ${String(input.operation)}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const tracer = new MockTracer();

  const exitCode = await runCli(
    {
      name: 'observability',
      cases: CASES_GLOB,
      execute,
      judge: judgeSelector(() => shapeMatchJudge()),
      reportsDir: REPORTS_DIR,
      tracer,
    },
    { argv: process.argv.slice(2) },
  );

  process.stdout.write(
    `Observability eval complete. Tracer recorded ${tracer.spans.length} spans.\n`,
  );

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `Observability eval crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
