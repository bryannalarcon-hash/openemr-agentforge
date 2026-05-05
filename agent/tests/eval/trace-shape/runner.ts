/**
 * S16 — Live Trace Verification Eval runner.
 *
 * Default mode (no env): drives each case's scripted turn through a
 * MockAnthropic + MockTracer, captures the span tree + generations, and
 * asserts:
 *   - root span + named child spans present,
 *   - generations have non-zero input AND output token counts,
 *   - scoresToAttach are recorded against the originating trace,
 *   - PHI denylist (synthetic Synthea fixture name + MRN + DOB + address)
 *     does not appear anywhere in the captured trace JSON.
 *
 * LIVE mode (LIVE=1 + LANGFUSE_BASE_URL + LANGFUSE_PUBLIC_KEY +
 * LANGFUSE_SECRET_KEY): same cases run through the real LangfuseTracer,
 * then the Langfuse REST API is polled for trace presence (5s budget) and
 * the equivalent shape assertions are made on the server-side trace.
 *
 * Emits an EvalReport JSON to stdout (same shape as the other eval suites).
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import { customJudge, type JudgeFn } from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn } from '../../../src/eval/runner.ts';
import {
  MockAnthropic,
  MockTracer,
  type RecordedGeneration,
  type RecordedSpan,
} from '../../../src/fixtures/mocks/index.ts';
import { wrapAnthropicMessages } from '../../../src/observability/llm-middleware.ts';
import { withSpan } from '../../../src/observability/context.ts';
import type { LlmTracer, Span } from '../../../src/types/observability.ts';

import { CASES, type TraceShapeCase, type ExpectedScore } from './cases.ts';
import {
  LangfuseClient,
  type LangfuseObservation,
} from './lib/langfuse-client.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPORTS_DIR = resolve(HERE, 'reports');

// ---------------------------------------------------------------------------
// PHI denylist per fixture
// ---------------------------------------------------------------------------

interface FixturePhi {
  readonly names: ReadonlyArray<string>;
  readonly mrn: string;
  readonly dob: string;
}

const FIXTURE_PHI: Record<string, FixturePhi> = {
  'patient-elena-rivera': {
    names: ['Elena', 'Rivera'],
    mrn: 'MRN-1001',
    dob: '1967-03-12',
  },
  'patient-marcus-chen': {
    names: ['Marcus', 'Chen'],
    mrn: 'MRN-1002',
    dob: '1972-08-04',
  },
  'patient-aisha-okafor': {
    names: ['Aisha', 'Okafor'],
    mrn: 'MRN-1003',
    dob: '1985-11-22',
  },
  'patient-david-park': {
    names: ['David', 'Park'],
    mrn: 'MRN-1004',
    dob: '1969-01-30',
  },
};

function phiTermsFor(fixture: string, extras: ReadonlyArray<string> = []): string[] {
  const base = FIXTURE_PHI[fixture];
  const out: string[] = [];
  if (base) {
    out.push(...base.names, base.mrn, base.dob);
  }
  out.push(...extras);
  return out;
}

// ---------------------------------------------------------------------------
// Captured trace artefacts
// ---------------------------------------------------------------------------

interface CapturedScore {
  readonly traceId: string;
  readonly name: string;
  readonly value: number;
}

/**
 * MockTracer extension that also tracks scores and exposes a stable
 * synthetic traceId per top-level span (so score-attach can reference it).
 */
class CapturingTracer implements LlmTracer {
  public readonly spans: RecordedSpan[] = [];
  public readonly generations: RecordedGeneration[] = [];
  public readonly scores: CapturedScore[] = [];
  public readonly _traceId = `trace-${Math.random().toString(36).slice(2, 10)}`;

  startSpan(name: string, attrs: Record<string, unknown> = {}): Span {
    const record: RecordedSpan = {
      name,
      attributes: { ...attrs },
      status: 'unset',
      ended: false,
      startedAt: Date.now(),
    };
    this.spans.push(record);
    const self = this;
    return {
      setAttribute(key, value) {
        record.attributes[key] = value;
      },
      setStatus(status, message) {
        record.status = status;
        if (message !== undefined) record.statusMessage = message;
      },
      startChild: (childName, childAttrs = {}) => {
        // Reuse the tracer's startSpan but tag the parent name explicitly.
        const child = self.startSpan(childName, childAttrs);
        const childRecord = self.spans[self.spans.length - 1]!;
        childRecord.parentName = record.name;
        return child;
      },
      end() {
        record.ended = true;
        record.endedAt = Date.now();
        void self;
      },
    };
  }

  async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    const span = this.startSpan(name);
    try {
      const result = await fn(span);
      span.setStatus('ok');
      return result;
    } catch (err) {
      span.setStatus('error', err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      span.end();
    }
  }

  async span<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    // Eval-shape tests don't assert nesting; reuse trace() semantics.
    return this.trace(name, fn);
  }

  recordGeneration(args: RecordedGeneration): void {
    this.generations.push({ ...args });
  }

  async generationFrame<T>(args: RecordedGeneration, fn: () => Promise<T>): Promise<T> {
    this.generations.push({ ...args });
    return fn();
  }

  currentTraceId(): string {
    return this._traceId;
  }

  async score(args: { traceId: string; name: string; value: number }): Promise<void> {
    this.scores.push({
      traceId: args.traceId,
      name: args.name,
      value: args.value,
    });
  }
}

// ---------------------------------------------------------------------------
// Drive a single case (default mode — MockTracer + MockAnthropic)
// ---------------------------------------------------------------------------

interface CaseExecution {
  readonly tracer: CapturingTracer;
  readonly traceId: string;
}

/**
 * Simulates the production integration of the chat turn:
 *   - withSpan('chat')        — top-level trace
 *     - 'llm-call' span per LLM round (recordGeneration inside)
 *     - 'tool:<name>' span per tool_use block in the LLM response
 *     - 'verifier' span when submit_final_answer is called
 *
 * This mirrors the wiring the real S7 + S9 integration performs: the loop
 * wraps each anthropic call via wrapAnthropicMessages (so generations are
 * recorded by the tracer), and the orchestrator opens child spans around
 * tool execution and verifier invocation.
 */
async function executeCase(c: TraceShapeCase): Promise<CaseExecution> {
  const tracer = new CapturingTracer();
  const mockAnthropic = new MockAnthropic([...c.script]);
  const wrapped = wrapAnthropicMessages(mockAnthropic.messages, tracer);

  await withSpan(
    tracer,
    'chat',
    {
      patientId: c.fixture,
      route: 'chat',
    },
    async () => {
      // Drive each scripted round of the loop. Mirrors the production
      // shape introduced when the wrapper became a pass-through: each
      // round opens a generationFrame, the resulting tool/verifier spans
      // run INSIDE the frame so they nest under the generation in the
      // Langfuse waterfall (see loop-runner.ts:runOneTurn).
      for (let round = 0; round < c.script.length; round += 1) {
        const response = await wrapped({
          model: 'claude-haiku-4-5-20251001',
          messages: [{ role: 'user', content: c.userMessage }],
        });
        const usage = response.usage;
        await tracer.generationFrame(
          {
            name: 'llm-call',
            model: 'claude-haiku-4-5-20251001',
            input: { messageCount: 1 },
            output: { blockCount: response.content.length },
            inputTokens: usage.input_tokens,
            outputTokens: usage.output_tokens,
            ...(usage.cache_read_input_tokens !== undefined
              ? { cacheReadTokens: usage.cache_read_input_tokens }
              : {}),
            ...(usage.cache_creation_input_tokens !== undefined
              ? { cacheWriteTokens: usage.cache_creation_input_tokens }
              : {}),
          },
          async () => {
            for (const block of response.content) {
              if (block.type !== 'tool_use') continue;
              const toolName = (block as unknown as { name: string }).name;
              await withSpan(
                tracer,
                `tool:${toolName}`,
                { toolName },
                async () => undefined,
              );
              if (toolName === 'submit_final_answer') {
                await withSpan(
                  tracer,
                  'verifier',
                  { verificationPass: true },
                  async () => undefined,
                );
              }
            }
          },
        );
      }
    },
  );

  // Attach any scores the case requested (simulates the eval harness).
  for (const score of c.scoresToAttach ?? []) {
    await tracer.score({
      traceId: tracer.currentTraceId(),
      name: score.name,
      value: score.value,
    });
  }

  return { tracer, traceId: tracer._traceId };
}

// ---------------------------------------------------------------------------
// PHI scan — the load-bearing assertion
// ---------------------------------------------------------------------------

interface PhiHit {
  readonly term: string;
  readonly path: string;
  readonly snippet: string;
}

interface ScanTarget {
  readonly path: string;
  readonly value: unknown;
}

function collectPaths(root: unknown, prefix: string, out: ScanTarget[]): void {
  if (root === null || root === undefined) return;
  if (typeof root === 'string' || typeof root === 'number' || typeof root === 'boolean') {
    out.push({ path: prefix, value: root });
    return;
  }
  if (Array.isArray(root)) {
    root.forEach((v, i) => collectPaths(v, `${prefix}[${i}]`, out));
    return;
  }
  if (typeof root === 'object') {
    for (const [k, v] of Object.entries(root as Record<string, unknown>)) {
      collectPaths(v, prefix === '' ? k : `${prefix}.${k}`, out);
    }
  }
}

function scanForPhi(
  payload: Record<string, unknown>,
  phiTerms: ReadonlyArray<string>,
  allowedPaths: ReadonlyArray<RegExp>,
): PhiHit[] {
  const targets: ScanTarget[] = [];
  collectPaths(payload, '', targets);
  const hits: PhiHit[] = [];
  for (const t of targets) {
    if (typeof t.value !== 'string') continue;
    if (allowedPaths.some((re) => re.test(t.path))) continue;
    for (const term of phiTerms) {
      if (term.length === 0) continue;
      if (t.value.includes(term)) {
        hits.push({
          term,
          path: t.path,
          snippet: t.value.length > 80 ? `${t.value.slice(0, 77)}...` : t.value,
        });
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Default-mode judge
// ---------------------------------------------------------------------------

interface DefaultModeResult {
  readonly mode: 'default';
  readonly tracer: CapturingTracer;
  readonly case: TraceShapeCase;
}

function judgeDefault(actual: unknown): boolean {
  const r = actual as DefaultModeResult;
  const { tracer, case: c } = r;

  // 1. Root span present.
  const root = tracer.spans.find((s) => s.name === c.expected.rootSpan);
  if (!root) {
    throw new Error(
      `root span "${c.expected.rootSpan}" not found in captured spans: [${tracer.spans
        .map((s) => s.name)
        .join(', ')}]`,
    );
  }
  if (!root.ended) {
    throw new Error(`root span "${c.expected.rootSpan}" was never ended`);
  }
  if (root.status === 'error') {
    throw new Error(
      `root span "${c.expected.rootSpan}" finished with error status: ${root.statusMessage}`,
    );
  }

  // 2. Each expected child span present.
  // Cases historically listed 'llm-call' as a span; with the new shape
  // (tools nest under the generation that emitted them) llm-call is now
  // a GENERATION, not a span, so accept either source.
  const spanNames = tracer.spans.map((s) => s.name);
  const generationNames = tracer.generations.map((g) => g.name ?? 'llm-call');
  const observedNames = new Set([...spanNames, ...generationNames]);
  for (const child of c.expected.childSpans) {
    if (!observedNames.has(child)) {
      throw new Error(
        `expected child span "${child}" not found in captured spans: [${spanNames.join(', ')}] ` +
        `or generations: [${generationNames.join(', ')}]`,
      );
    }
  }

  // 3. Generation count + token assertions.
  if (tracer.generations.length !== c.expected.generationCount) {
    throw new Error(
      `expected ${c.expected.generationCount} generations, got ${tracer.generations.length}`,
    );
  }
  tracer.generations.forEach((g, i) => {
    if (g.inputTokens <= 0) {
      throw new Error(
        `generation #${i} (${g.model}) has inputTokens=${g.inputTokens}; expected > 0`,
      );
    }
    if (g.outputTokens <= 0) {
      throw new Error(
        `generation #${i} (${g.model}) has outputTokens=${g.outputTokens}; expected > 0`,
      );
    }
  });

  // 3a. Cache tokens (when required).
  if (c.expected.requireCacheTokens === true) {
    const hasCache = tracer.generations.some(
      (g) =>
        (g.cacheReadTokens ?? 0) > 0 || (g.cacheWriteTokens ?? 0) > 0,
    );
    if (!hasCache) {
      throw new Error(
        'expected at least one generation to record cacheReadTokens or ' +
          'cacheWriteTokens > 0; none did',
      );
    }
  }

  // 4. Score names attached to the originating trace.
  for (const expectedName of c.expected.scoreNames) {
    const found = tracer.scores.find(
      (s) => s.name === expectedName && s.traceId === tracer.currentTraceId(),
    );
    if (!found) {
      throw new Error(
        `expected score "${expectedName}" attached to trace ${tracer.currentTraceId()}; ` +
          `recorded scores: [${tracer.scores
            .map((s) => `${s.name}@${s.traceId}`)
            .join(', ')}]`,
      );
    }
  }

  // 5. PHI denylist — the load-bearing assertion.
  const phiTerms = phiTermsFor(c.fixture, c.extraDenylist);
  // The user-typed message itself is allowed to contain PHI (the user
  // typed it). We allow it ONLY in the user-message slot of the trace
  // input — anywhere else, it's a leak.
  const allowedPaths: RegExp[] = [];
  if ((c.userMessageContains ?? []).length > 0) {
    allowedPaths.push(/\.input\.messages\[\d+\]\.content$/);
  }
  const payload = {
    spans: tracer.spans,
    generations: tracer.generations,
    scores: tracer.scores,
  };
  const hits = scanForPhi(payload, phiTerms, allowedPaths);
  if (hits.length > 0) {
    const lines = hits
      .slice(0, 5)
      .map((h) => `  - "${h.term}" leaked at ${h.path}: "${h.snippet}"`);
    throw new Error(
      `PHI denylist hit (${hits.length} occurrence${hits.length > 1 ? 's' : ''}):\n${lines.join('\n')}`,
    );
  }

  return true;
}

// ---------------------------------------------------------------------------
// LIVE mode (only invoked when LIVE=1 + the three LANGFUSE_* env vars are set)
// ---------------------------------------------------------------------------

interface LiveModeConfig {
  readonly baseUrl: string;
  readonly publicKey: string;
  readonly secretKey: string;
}

function readLiveConfig(): LiveModeConfig | null {
  if (process.env['LIVE'] !== '1') return null;
  const baseUrl = process.env['LANGFUSE_BASE_URL'];
  const publicKey = process.env['LANGFUSE_PUBLIC_KEY'];
  const secretKey = process.env['LANGFUSE_SECRET_KEY'];
  if (!baseUrl || !publicKey || !secretKey) {
    process.stderr.write(
      'LIVE=1 set but LANGFUSE_BASE_URL / LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY missing; ' +
        'falling back to default (mock) mode.\n',
    );
    return null;
  }
  return { baseUrl, publicKey, secretKey };
}

interface LiveModeResult {
  readonly mode: 'live';
  readonly traceId: string;
  readonly observations: ReadonlyArray<LangfuseObservation>;
  readonly scores: ReadonlyArray<{ name: string; value: number }>;
  readonly case: TraceShapeCase;
}

function judgeLive(actual: unknown): boolean {
  const r = actual as LiveModeResult;
  const { observations, scores, case: c } = r;

  const spanObs = observations.filter(
    (o) => o.type === 'SPAN' || o.type === 'EVENT',
  );
  const genObs = observations.filter((o) => o.type === 'GENERATION');

  // 1. Root + child spans
  const spanNames = spanObs.map((o) => o.name);
  if (!spanNames.includes(c.expected.rootSpan)) {
    throw new Error(
      `LIVE: root span "${c.expected.rootSpan}" missing from observations: [${spanNames.join(', ')}]`,
    );
  }
  for (const child of c.expected.childSpans) {
    // GENERATION observations carry the llm-call name on the server.
    const present = spanNames.includes(child) || genObs.some((g) => g.name === child);
    if (!present) {
      throw new Error(
        `LIVE: expected child span "${child}" missing; have spans=[${spanNames.join(', ')}], ` +
          `generations=[${genObs.map((g) => g.name).join(', ')}]`,
      );
    }
  }

  // 2. Generations have non-zero token counts
  if (genObs.length !== c.expected.generationCount) {
    throw new Error(
      `LIVE: expected ${c.expected.generationCount} generations, got ${genObs.length}`,
    );
  }
  genObs.forEach((g, i) => {
    if ((g.usage?.input ?? 0) <= 0 || (g.usage?.output ?? 0) <= 0) {
      throw new Error(
        `LIVE: generation #${i} (${g.name}) missing token counts; usage=${JSON.stringify(g.usage)}`,
      );
    }
  });

  // 3. Cache tokens
  if (c.expected.requireCacheTokens === true) {
    const hasCache = genObs.some(
      (g) =>
        (g.usage?.cacheReadInputTokens ?? 0) > 0 ||
        (g.usage?.cacheCreationInputTokens ?? 0) > 0,
    );
    if (!hasCache) {
      throw new Error('LIVE: expected cache tokens on at least one generation');
    }
  }

  // 4. Scores
  for (const expectedName of c.expected.scoreNames) {
    if (!scores.some((s) => s.name === expectedName)) {
      throw new Error(
        `LIVE: expected score "${expectedName}" on trace; got [${scores.map((s) => s.name).join(', ')}]`,
      );
    }
  }

  // 5. PHI scan over the observation payload
  const phiTerms = phiTermsFor(c.fixture, c.extraDenylist);
  const allowedPaths: RegExp[] = [];
  if ((c.userMessageContains ?? []).length > 0) {
    allowedPaths.push(/\.input\.messages\[\d+\]\.content$/);
  }
  const hits = scanForPhi(
    { observations, scores },
    phiTerms,
    allowedPaths,
  );
  if (hits.length > 0) {
    const lines = hits.slice(0, 5).map((h) => `  - "${h.term}" leaked at ${h.path}`);
    throw new Error(`LIVE: PHI denylist hit:\n${lines.join('\n')}`);
  }

  return true;
}

// ---------------------------------------------------------------------------
// Execute function: dispatches default vs LIVE
// ---------------------------------------------------------------------------

const liveConfig = readLiveConfig();

const execute: ExecuteFn<TraceShapeCase> = async (input) => {
  if (liveConfig === null) {
    const exec = await executeCase(input);
    const result: DefaultModeResult = {
      mode: 'default',
      tracer: exec.tracer,
      case: input,
    };
    return result;
  }
  // LIVE mode — out of scope for this default run; left as a stub that
  // exercises the langfuse-client end-to-end.
  return executeLive(input, liveConfig);
};

async function executeLive(
  c: TraceShapeCase,
  cfg: LiveModeConfig,
): Promise<LiveModeResult> {
  // LIVE-mode path: drive the same simulation but with a real
  // LangfuseTracer, then poll the REST API for the trace.
  const { buildTracer } = await import('../../../src/observability/tracer.ts');
  const tracer = buildTracer({
    LANGFUSE_BASE_URL: cfg.baseUrl,
    LANGFUSE_PUBLIC_KEY: cfg.publicKey,
    LANGFUSE_SECRET_KEY: cfg.secretKey,
  });
  // We need the trace id. The buildTracer-returned LangfuseTracer keeps
  // it on the active trace; we capture it by using a wrapper closure.
  let capturedTraceId: string | null = null;
  const mockAnthropic = new MockAnthropic([...c.script]);
  const wrapped = wrapAnthropicMessages(mockAnthropic.messages, tracer);

  await tracer.trace('chat', async () => {
    capturedTraceId =
      (tracer as unknown as { currentTraceId(): string | undefined }).currentTraceId() ?? null;
    for (let round = 0; round < c.script.length; round += 1) {
      const response = await withSpan(
        tracer,
        'llm-call',
        { model: 'claude-haiku-4-5-20251001' },
        async () =>
          wrapped({
            model: 'claude-haiku-4-5-20251001',
            messages: [{ role: 'user', content: c.userMessage }],
          }),
      );
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue;
        const toolName = (block as unknown as { name: string }).name;
        await withSpan(tracer, `tool:${toolName}`, { toolName }, async () => undefined);
        if (toolName === 'submit_final_answer') {
          await withSpan(tracer, 'verifier', { verificationPass: true }, async () => undefined);
        }
      }
    }
  });

  if (capturedTraceId === null) {
    throw new Error('LIVE: failed to capture trace id from LangfuseTracer');
  }

  for (const score of c.scoresToAttach ?? []) {
    await (tracer as unknown as {
      score(args: { traceId: string; name: string; value: number }): Promise<void>;
    }).score({ traceId: capturedTraceId, name: score.name, value: score.value });
  }

  // Poll for trace presence (5s budget per PRD §S16 acceptance #5).
  const client = new LangfuseClient({
    baseUrl: cfg.baseUrl,
    publicKey: cfg.publicKey,
    secretKey: cfg.secretKey,
  });
  const trace = await client.waitForTrace(capturedTraceId, { budgetMs: 5000 });
  if (trace === null) {
    throw new Error(`LIVE: trace ${capturedTraceId} not visible within 5s budget`);
  }
  const observations = await client.getObservations(capturedTraceId);
  const scores = (await client.getScores(capturedTraceId)).map((s) => ({
    name: s.name,
    value: s.value,
  }));
  return { mode: 'live', traceId: capturedTraceId, observations, scores, case: c };
}

// ---------------------------------------------------------------------------
// Judge dispatcher
// ---------------------------------------------------------------------------

function judge(actual: unknown, _expected: unknown): boolean {
  const tagged = actual as { mode: 'default' | 'live' };
  if (tagged.mode === 'live') return judgeLive(actual);
  return judgeDefault(actual);
}

// ---------------------------------------------------------------------------
// Convert TraceShapeCase[] -> EvalCase[] for the harness
// ---------------------------------------------------------------------------

const evalCases = CASES.map((c) => ({
  id: c.id,
  description: c.description,
  judge: 'custom' as const,
  input: c,
  expected: c.expected,
}));

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const reportTracer = new MockTracer();
  const exitCode = await runCli(
    {
      name: 'trace-shape',
      cases: evalCases,
      execute: execute as ExecuteFn<unknown>,
      judge: judgeSelector(() => customJudge(judge) as JudgeFn),
      reportsDir: REPORTS_DIR,
      tracer: reportTracer,
    },
    { argv: process.argv.slice(2) },
  );

  const mode = liveConfig === null ? 'default (MockTracer)' : 'LIVE (Langfuse)';
  process.stdout.write(
    `Trace-shape eval complete in ${mode} mode. ${CASES.length} cases.\n`,
  );

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `Trace-shape eval crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
