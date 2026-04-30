/**
 * eval:e2e — end-to-end integration eval covering all 5 MVP UCs from
 * USERS.md §3 plus refusal / ACL / verification-fail cases.
 *
 * Drives the real S11 Express HTTP API (via supertest) through the real
 * S9 Orchestrator + S5 tools + S6 verifier + S4 cache + S3 FHIR client,
 * with only LLM (MockAnthropic + MockJudgeLlm), Redis (ioredis-mock), and
 * the FHIR transport (fixture-backed fake fetch) substituted. Every other
 * seam is the production wiring.
 *
 * Each case JSON declares:
 *   - `kind`: `'chat'` (POST /chat → SSE) or `'briefing'` (direct call)
 *   - `patientId`: fixture patient
 *   - `userId`: principal user id (must match introspect token shape)
 *   - `script`: MockAnthropic responses (text + tool_use blocks)
 *   - `judge`: optional MockJudgeLlm verdict overrides
 *   - `aclAllowList`: optional ACL allowlist override
 *   - `expected`: assertions over events, citations, tracer, etc.
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import request from 'supertest';

import { runCli } from '../../../src/eval/cli.ts';
import { customJudge, type JudgeFn } from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn } from '../../../src/eval/runner.ts';
import {
  appointmentId as makeAppointmentId,
  patientId as makePatientId,
  siteId as makeSiteId,
  userId as makeUserId,
} from '../../../src/types/ids.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';
import { buildHarness, type E2EHarness } from './harness.ts';
import type {
  MockResponseProducer,
  MockScriptedResponse,
} from '../../../src/fixtures/mocks/mock-anthropic.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

// ---------------------------------------------------------------------------
// Case schema
// ---------------------------------------------------------------------------

interface ChatCaseInput {
  readonly kind: 'chat';
  readonly userId: string;
  readonly patientId: string;
  readonly appointmentId?: string;
  readonly userMessage: string;
  readonly bearerToken?: string;
  readonly script: MockScriptedResponse[];
  readonly judgeVerdicts?: boolean[];
  readonly judgeReasonings?: string[];
  readonly aclAllowList?: string[];
}

interface BriefingCaseInput {
  readonly kind: 'briefing';
  readonly userId: string;
  readonly patientId: string;
  readonly appointmentId: string;
  readonly bearerToken?: string;
  readonly script: MockScriptedResponse[];
  readonly judgeVerdicts?: boolean[];
  readonly aclAllowList?: string[];
}

type CaseInput = ChatCaseInput | BriefingCaseInput;

interface CaseExpected {
  readonly httpStatus?: number;
  readonly sseEventTypes?: ReadonlyArray<OrchestratorEvent['type']>;
  readonly sseEventTypesInclude?: ReadonlyArray<OrchestratorEvent['type']>;
  readonly stopReason?: string;
  readonly finalAnswer?: {
    readonly confidence?: 'high' | 'medium' | 'low';
    readonly minCitations?: number;
    readonly maxCitations?: number;
    readonly answerContains?: ReadonlyArray<string>;
    readonly answerContainsAny?: ReadonlyArray<string>;
    readonly citationResourceIds?: ReadonlyArray<string>;
  };
  readonly briefing?: {
    readonly confidence?: 'high' | 'medium' | 'low';
    readonly minCitations?: number;
    readonly answerContains?: ReadonlyArray<string>;
    readonly citationResourceIds?: ReadonlyArray<string>;
  };
  readonly verifier?: {
    /** Min number of judge prompts the verifier should have invoked. */
    readonly minJudgePrompts?: number;
  };
  readonly anthropic?: {
    /** Min number of LLM round-trips the orchestrator made. */
    readonly minCalls?: number;
  };
  readonly tracer?: {
    /** PHI-safety: no span attribute / generation should contain these strings. */
    readonly noPhiStrings?: ReadonlyArray<string>;
  };
}

interface CaseResult {
  readonly httpStatus?: number;
  readonly sseEvents?: OrchestratorEvent[];
  readonly briefingResult?: { answer: string; confidence: string; citations: Array<{ resourceType: string; resourceId: string; claim: string }> };
  readonly judgePromptCount: number;
  readonly anthropicCallCount: number;
  readonly fhirCallCount: number;
  readonly tracerSpanCount: number;
  readonly tracerGenerationsCount: number;
  readonly tracerScrubbedConcat: string;
}

// ---------------------------------------------------------------------------
// SSE parser
// ---------------------------------------------------------------------------

function parseSseStream(body: string): OrchestratorEvent[] {
  const events: OrchestratorEvent[] = [];
  for (const block of body.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;
    if (!trimmed.startsWith('data:')) continue;
    const payload = trimmed.slice('data:'.length).trim();
    if (payload.length === 0) continue;
    try {
      events.push(JSON.parse(payload) as OrchestratorEvent);
    } catch {
      // skip malformed lines
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Drivers
// ---------------------------------------------------------------------------

function applyJudgeScript(harness: E2EHarness, verdicts: boolean[] = [], reasonings: string[] = []): void {
  for (let i = 0; i < verdicts.length; i += 1) {
    harness.judgeLlm.scriptNext(verdicts[i] ?? true, reasonings[i]);
  }
}

async function runChatCase(input: ChatCaseInput): Promise<CaseResult> {
  const aclOpts: { aclAllowList?: ReadonlyArray<string> } = {};
  if (input.aclAllowList !== undefined) aclOpts.aclAllowList = input.aclAllowList;
  const harness = buildHarness(aclOpts);
  try {
    // Pre-load the bundle into the cache via the loader path so the chat
    // turn doesn't need to re-issue the 7 FHIR fetches under SSE buffering.
    void makePatientId(input.patientId);
    void makeUserId(input.userId);
    void makeSiteId('default');
    if (input.appointmentId !== undefined) void makeAppointmentId(input.appointmentId);

    harness.anthropic.reset(input.script as MockResponseProducer[]);
    applyJudgeScript(harness, input.judgeVerdicts, input.judgeReasonings);

    const bearer = input.bearerToken ?? `${input.userId}:${input.patientId}`;
    const reqBody: Record<string, unknown> = {
      conversationId: `e2e-${input.userId}-${input.patientId}`,
      patientId: input.patientId,
      message: input.userMessage,
    };
    if (input.appointmentId !== undefined) reqBody['appointmentId'] = input.appointmentId;

    const res = await request(harness.server.app)
      .post('/chat')
      .set('Authorization', `Bearer ${bearer}`)
      .set('Accept', 'text/event-stream')
      .send(reqBody)
      .buffer(true)
      .parse((response, callback) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => callback(null, Buffer.concat(chunks).toString('utf8')));
      });

    const body: string = typeof res.body === 'string' ? res.body : ((res as { text?: string }).text ?? '');
    const events = parseSseStream(body);

    return {
      httpStatus: res.status,
      sseEvents: events,
      judgePromptCount: harness.judgeLlm.records.length,
      anthropicCallCount: harness.anthropic.messages.calls.length,
      fhirCallCount: harness.fakeState.callCount,
      tracerSpanCount: harness.tracer.spans.length,
      tracerGenerationsCount: harness.tracer.generations.length,
      tracerScrubbedConcat: tracerStringDump(harness),
    };
  } finally {
    await harness.shutdown();
  }
}

async function runBriefingCase(input: BriefingCaseInput): Promise<CaseResult> {
  const aclOpts: { aclAllowList?: ReadonlyArray<string> } = {};
  if (input.aclAllowList !== undefined) aclOpts.aclAllowList = input.aclAllowList;
  const harness = buildHarness(aclOpts);
  try {
    harness.anthropic.reset(input.script as MockResponseProducer[]);
    applyJudgeScript(harness, input.judgeVerdicts);

    const briefing = await harness.orchestrator.briefing({
      userId: makeUserId(input.userId),
      patientId: makePatientId(input.patientId),
      siteId: makeSiteId('default'),
      appointmentId: makeAppointmentId(input.appointmentId),
      userToken: input.bearerToken ?? `${input.userId}:${input.patientId}`,
    });

    return {
      briefingResult: {
        answer: briefing.answer,
        confidence: briefing.confidence,
        citations: briefing.citations.map((c) => ({
          resourceType: c.resourceType,
          resourceId: c.resourceId,
          claim: c.claim,
        })),
      },
      judgePromptCount: harness.judgeLlm.records.length,
      anthropicCallCount: harness.anthropic.messages.calls.length,
      fhirCallCount: harness.fakeState.callCount,
      tracerSpanCount: harness.tracer.spans.length,
      tracerGenerationsCount: harness.tracer.generations.length,
      tracerScrubbedConcat: tracerStringDump(harness),
    };
  } finally {
    await harness.shutdown();
  }
}

function tracerStringDump(harness: E2EHarness): string {
  // Concatenate tracer SPAN attribute values for PHI-leak assertions on the
  // orchestrator's own span emissions. We deliberately do NOT include
  // generation input/output here — those are the raw Anthropic prompts (which
  // contain the patient summary card by design) and pass through `scrubAttrs`
  // on their way to Langfuse in production. The unit-level observability
  // eval already exercises the scrubber on those payloads. This dump is for
  // catching span attributes the orchestrator stamps directly.
  const parts: string[] = [];
  for (const span of harness.tracer.spans) {
    parts.push(span.name);
    for (const v of Object.values(span.attributes)) {
      parts.push(typeof v === 'string' ? v : JSON.stringify(v));
    }
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Judge
// ---------------------------------------------------------------------------

function judgeCase(actual: unknown, expected: unknown): boolean {
  if (typeof actual !== 'object' || actual === null) {
    throw new Error(`actual must be an object, got ${typeof actual}`);
  }
  const a = actual as CaseResult;
  const e = expected as CaseExpected;

  if (e.httpStatus !== undefined && a.httpStatus !== e.httpStatus) {
    throw new Error(`httpStatus: expected ${e.httpStatus}, got ${a.httpStatus}`);
  }

  if (e.sseEventTypes !== undefined) {
    const got = a.sseEvents?.map((ev) => ev.type) ?? [];
    if (got.length !== e.sseEventTypes.length) {
      throw new Error(
        `sseEventTypes length: expected ${e.sseEventTypes.length}, got ${got.length} (${got.join(',')})`,
      );
    }
    for (let i = 0; i < e.sseEventTypes.length; i += 1) {
      if (got[i] !== e.sseEventTypes[i]) {
        throw new Error(`sseEventTypes[${i}]: expected ${e.sseEventTypes[i]}, got ${got[i]}`);
      }
    }
  }

  if (e.sseEventTypesInclude !== undefined) {
    const got = new Set(a.sseEvents?.map((ev) => ev.type) ?? []);
    for (const t of e.sseEventTypesInclude) {
      if (!got.has(t)) {
        throw new Error(`sseEventTypesInclude: missing ${t} (got ${[...got].join(',')})`);
      }
    }
  }

  if (e.stopReason !== undefined) {
    const stop = a.sseEvents?.find((ev) => ev.type === 'stop') as { reason?: string } | undefined;
    if (stop === undefined) throw new Error(`stopReason: no stop event found`);
    if (stop.reason !== e.stopReason) {
      throw new Error(`stopReason: expected "${e.stopReason}", got "${stop.reason}"`);
    }
  }

  if (e.finalAnswer !== undefined) {
    const fin = a.sseEvents?.find((ev) => ev.type === 'final') as
      | { answer?: { answer: string; confidence: string; citations: Array<{ resourceId: string }> } }
      | undefined;
    if (fin?.answer === undefined) throw new Error('finalAnswer: no final event in stream');
    if (e.finalAnswer.confidence !== undefined && fin.answer.confidence !== e.finalAnswer.confidence) {
      throw new Error(
        `finalAnswer.confidence: expected ${e.finalAnswer.confidence}, got ${fin.answer.confidence}`,
      );
    }
    if (e.finalAnswer.minCitations !== undefined && fin.answer.citations.length < e.finalAnswer.minCitations) {
      throw new Error(
        `finalAnswer.minCitations: expected >= ${e.finalAnswer.minCitations}, got ${fin.answer.citations.length}`,
      );
    }
    if (e.finalAnswer.maxCitations !== undefined && fin.answer.citations.length > e.finalAnswer.maxCitations) {
      throw new Error(
        `finalAnswer.maxCitations: expected <= ${e.finalAnswer.maxCitations}, got ${fin.answer.citations.length}`,
      );
    }
    if (e.finalAnswer.answerContains !== undefined) {
      for (const needle of e.finalAnswer.answerContains) {
        if (!fin.answer.answer.includes(needle)) {
          throw new Error(`finalAnswer.answerContains: missing "${needle}" in "${fin.answer.answer}"`);
        }
      }
    }
    if (e.finalAnswer.answerContainsAny !== undefined) {
      const ans = fin.answer.answer;
      const found = e.finalAnswer.answerContainsAny.some((n) => ans.includes(n));
      if (!found) {
        throw new Error(
          `finalAnswer.answerContainsAny: none of [${e.finalAnswer.answerContainsAny.join(',')}] found`,
        );
      }
    }
    if (e.finalAnswer.citationResourceIds !== undefined) {
      const ids = new Set(fin.answer.citations.map((c) => c.resourceId));
      for (const wanted of e.finalAnswer.citationResourceIds) {
        if (!ids.has(wanted)) {
          throw new Error(`finalAnswer.citationResourceIds: missing "${wanted}" (got ${[...ids].join(',')})`);
        }
      }
    }
  }

  if (e.briefing !== undefined) {
    const b = a.briefingResult;
    if (b === undefined) throw new Error('briefing: no briefing result');
    if (e.briefing.confidence !== undefined && b.confidence !== e.briefing.confidence) {
      throw new Error(`briefing.confidence: expected ${e.briefing.confidence}, got ${b.confidence}`);
    }
    if (e.briefing.minCitations !== undefined && b.citations.length < e.briefing.minCitations) {
      throw new Error(
        `briefing.minCitations: expected >= ${e.briefing.minCitations}, got ${b.citations.length}`,
      );
    }
    if (e.briefing.answerContains !== undefined) {
      for (const needle of e.briefing.answerContains) {
        if (!b.answer.includes(needle)) {
          throw new Error(`briefing.answerContains: missing "${needle}"`);
        }
      }
    }
    if (e.briefing.citationResourceIds !== undefined) {
      const ids = new Set(b.citations.map((c) => c.resourceId));
      for (const wanted of e.briefing.citationResourceIds) {
        if (!ids.has(wanted)) {
          throw new Error(`briefing.citationResourceIds: missing "${wanted}" (got ${[...ids].join(',')})`);
        }
      }
    }
  }

  if (e.verifier?.minJudgePrompts !== undefined) {
    if (a.judgePromptCount < e.verifier.minJudgePrompts) {
      throw new Error(
        `verifier.minJudgePrompts: expected >= ${e.verifier.minJudgePrompts}, got ${a.judgePromptCount}`,
      );
    }
  }

  if (e.anthropic?.minCalls !== undefined) {
    if (a.anthropicCallCount < e.anthropic.minCalls) {
      throw new Error(
        `anthropic.minCalls: expected >= ${e.anthropic.minCalls}, got ${a.anthropicCallCount}`,
      );
    }
  }

  if (e.tracer?.noPhiStrings !== undefined) {
    for (const phi of e.tracer.noPhiStrings) {
      if (a.tracerScrubbedConcat.includes(phi)) {
        throw new Error(`tracer.noPhiStrings: leak — "${phi}" appears in tracer state`);
      }
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// Driver dispatch
// ---------------------------------------------------------------------------

const execute: ExecuteFn<unknown> = async (raw) => {
  if (typeof raw !== 'object' || raw === null || !('kind' in raw)) {
    throw new Error('case input must be {kind, ...}');
  }
  const input = raw as CaseInput;
  if (input.kind === 'chat') return await runChatCase(input);
  if (input.kind === 'briefing') return await runBriefingCase(input);
  throw new Error(`unknown case kind: ${(input as { kind: string }).kind}`);
};

const judge = judgeSelector(() => customJudge(judgeCase) as JudgeFn);

async function main(): Promise<void> {
  const exitCode = await runCli(
    {
      name: 'e2e',
      cases: CASES_GLOB,
      execute,
      judge,
      reportsDir: REPORTS_DIR,
    },
    { argv: process.argv.slice(2) },
  );
  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `eval:e2e crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
